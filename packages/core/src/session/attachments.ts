/**
 * 채팅에서 붙인 맥락(파일·선택 영역·진단·변경 내용)을 지시문 뒤에 붙일 글로 만든다(UI 2단계).
 *
 * 읽기는 에이전트의 read_file 과 같은 규칙을 거친다: 프로젝트 밖·금지 이름·.agentignore 대상은 붙이지 않고
 * "붙이지 않음" 으로만 적는다. 그래서 화면이 무엇을 보내든 코어가 다시 걸러 낸다. 상용(외부) 모델이면
 * 이 글도 모델 호출의 일부이므로 처음 보낼 때 확인·비밀값 필터를 그대로 거친다.
 */
import { readFileSync } from "node:fs";
import { PathError, type ProjectFs } from "../fs/project-fs.js";
import { decodeText } from "../fs/text.js";
import type { VcsAdapter } from "../vcs/types.js";

export type Attachment =
  | { kind: "file"; path: string }
  /** 줄 번호는 1부터, 끝 줄 포함 */
  | { kind: "selection"; path: string; startLine: number; endLine: number }
  | { kind: "diagnostics"; items: Array<{ path: string; line: number; severity: string; message: string }> }
  /** 형상 관리 작업 사본 변경(paths 가 없으면 전체) */
  | { kind: "diff"; paths?: string[] | undefined };

export interface AttachmentLimits {
  /** 파일 하나에서 싣는 최대 줄 수(files.maxReadLines) */
  maxLines: number;
  /** 첨부 전체 최대 글자 수 */
  maxChars: number;
}

export interface RenderedAttachments {
  /** 지시문 뒤에 붙일 글(붙일 것이 없으면 "") */
  text: string;
  /** 붙이지 못한 것과 이유 */
  skipped: string[];
}

export const DEFAULT_ATTACHMENT_CHARS = 24_000;

function fence(text: string): string {
  // 내용에 ``` 가 있으면 더 긴 펜스로 감싼다
  const longest = Math.max(2, ...[...text.matchAll(/`{3,}/g)].map((m) => m[0].length));
  const mark = "`".repeat(longest + 1);
  return `${mark}\n${text}\n${mark}`;
}

function reason(error: unknown): string {
  if (error instanceof PathError) {
    return { invalid_path: "잘못된 경로", outside_project: "프로젝트 밖", forbidden: "에이전트가 다룰 수 없는 경로", ignored: ".agentignore 대상" }[error.code];
  }
  return error instanceof Error ? error.message : String(error);
}

function readLines(fs: ProjectFs, rel: string): { rel: string; lines: string[] } {
  const resolved = fs.resolve(rel, "read");
  const decoded = decodeText(readFileSync(resolved.abs));
  if (decoded.binary) throw new Error("이진 파일");
  return { rel: resolved.rel, lines: decoded.text.split("\n") };
}

export async function renderAttachments(items: readonly Attachment[], deps: { fs: ProjectFs; vcs?: VcsAdapter; limits: AttachmentLimits }): Promise<RenderedAttachments> {
  const parts: string[] = [];
  const skipped: string[] = [];
  let used = 0;
  const add = (title: string, body: string): void => {
    const room = deps.limits.maxChars - used;
    if (room <= 200) {
      skipped.push(`${title}: 첨부 상한(${deps.limits.maxChars}자)을 넘음`);
      return;
    }
    const clipped = body.length > room ? `${body.slice(0, room)}\n… (첨부 상한으로 잘림)` : body;
    used += clipped.length;
    parts.push(`### ${title}\n${clipped}`);
  };
  for (const item of items) {
    switch (item.kind) {
      case "file":
      case "selection": {
        let read;
        try {
          read = readLines(deps.fs, item.path);
        } catch (error) {
          skipped.push(`${item.path}: ${reason(error)}`);
          continue;
        }
        const from = item.kind === "selection" ? Math.max(1, item.startLine) : 1;
        const to = item.kind === "selection" ? Math.min(read.lines.length, item.endLine) : read.lines.length;
        const last = Math.min(to, from + deps.limits.maxLines - 1);
        const body = read.lines.slice(from - 1, last).join("\n");
        const more = last < to ? `\n… (${to - last}줄 더 있음 — 필요하면 read_file 로 읽는다)` : "";
        const title = item.kind === "selection" || from !== 1 || last !== read.lines.length ? `${read.rel} (${from}–${last}줄)` : read.rel;
        add(title, `${fence(body)}${more}`);
        break;
      }
      case "diagnostics": {
        const lines: string[] = [];
        for (const d of item.items) {
          try {
            const rel = deps.fs.resolve(d.path, "read").rel;
            lines.push(`- ${rel}:${d.line} [${d.severity}] ${d.message.split("\n")[0] ?? ""}`);
          } catch (error) {
            skipped.push(`진단 ${d.path}: ${reason(error)}`);
          }
        }
        if (lines.length > 0) add(`편집기 진단(${lines.length}개)`, lines.join("\n"));
        break;
      }
      case "diff": {
        if (deps.vcs === undefined) {
          skipped.push("변경 내용: 형상 관리(Git·SVN) 작업 사본이 아님");
          continue;
        }
        try {
          const diff = await deps.vcs.diff(item.paths);
          if (diff.trim() === "") skipped.push("변경 내용: 바뀐 것이 없음");
          else add(`작업 사본 변경(${deps.vcs.kind} diff)`, fence(diff));
        } catch (error) {
          skipped.push(`변경 내용: ${reason(error)}`);
        }
        break;
      }
    }
  }
  if (parts.length === 0 && skipped.length === 0) return { text: "", skipped };
  const head = "## 사용자가 붙인 맥락";
  const note = skipped.length === 0 ? "" : `\n\n(붙이지 않음: ${skipped.join("; ")})`;
  return { text: `${head}\n\n${parts.join("\n\n")}${note}`, skipped };
}
