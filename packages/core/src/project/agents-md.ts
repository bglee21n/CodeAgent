/**
 * AGENTS.md 계층 로딩(2단계 M12, PRD 7.5).
 *
 * - 루트 AGENTS.md 는 고정 앞부분(시스템 프롬프트 → 도구 정의 → 루트 AGENTS.md)에 싣는다.
 * - 서브 프로젝트 AGENTS.md 는 그 서브 프로젝트를 처음 건드릴 때 대화 뒤에 덧붙인다(앞부분을 바꾸지 않는다).
 * - 상한을 넘으면 금지 규칙 절(keepHeadings)은 원문 그대로 두고 나머지만 요약한다. 요약은 내용 해시로 캐시한다.
 * - AGENTS.md 는 프롬프트 문장일 뿐 설정·정책에 들어가지 않는다. 예외로 "수정 금지" 절의 경로는 보호 파일에 더한다.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { PathError, type ProjectFs } from "../fs/project-fs.js";
import { decodeText } from "../fs/text.js";

export const AGENTS_MD = "AGENTS.md";

/** 이 제목으로 시작하는 절의 경로는 보호 파일에 더한다 */
export const PROTECTED_HEADING = "수정 금지";

export interface AgentsMdSection {
  /** ## 다음 제목 글 */
  heading: string;
  /** 제목 줄을 포함한 원문 */
  text: string;
}

const H2 = /^##(?!#)\s*(.*?)\s*#*\s*$/;
const FENCE = /^\s*(```|~~~)/;

/** 수준 2 제목(##)으로 나눈다. 코드 블록 안의 ## 는 제목이 아니다. */
export function splitSections(text: string): { preamble: string; sections: AgentsMdSection[] } {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const preamble: string[] = [];
  const sections: { heading: string; lines: string[] }[] = [];
  let inFence = false;
  for (const line of lines) {
    if (FENCE.test(line)) inFence = !inFence;
    const m = inFence ? null : H2.exec(line);
    if (m !== null) {
      sections.push({ heading: m[1] ?? "", lines: [line] });
      continue;
    }
    const current = sections.at(-1);
    if (current === undefined) preamble.push(line);
    else current.lines.push(line);
  }
  return {
    preamble: preamble.join("\n").trim(),
    sections: sections.map((s) => ({ heading: s.heading, text: s.lines.join("\n").trimEnd() })),
  };
}

export function isKeptHeading(heading: string, keepHeadings: readonly string[]): boolean {
  const h = heading.trim();
  return keepHeadings.some((k) => h.startsWith(k.trim()));
}

/**
 * "수정 금지" 절의 목록 항목에서 경로를 뽑는다. 항목의 첫 `코드` 또는 첫 낱말이 경로다.
 * dirRel(그 AGENTS.md 가 있는 폴더) 기준 경로를 프로젝트 루트 기준으로 바꾼다. 프로젝트 밖(..)은 버린다.
 */
export function protectedPathsFrom(text: string, dirRel: string): string[] {
  const out: string[] = [];
  for (const section of splitSections(text).sections) {
    if (!section.heading.trim().startsWith(PROTECTED_HEADING)) continue;
    for (const line of section.text.split("\n").slice(1)) {
      const item = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)?.[1];
      if (item === undefined) continue;
      const code = /`([^`]+)`/.exec(item)?.[1];
      // "(없음)" 처럼 괄호로 시작하는 설명 줄은 경로가 아니다
      if (code === undefined && item.trim().startsWith("(")) continue;
      let p = (code ?? item.split(/\s+/)[0] ?? "").trim().replace(/[,:;—]+$/, "");
      p = p.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\//, "");
      if (p === "" || p.split("/").includes("..") || /\s/.test(p)) continue;
      out.push(dirRel === "" ? p : `${dirRel}/${p}`);
    }
  }
  return [...new Set(out)];
}

export type ReadAgentsMd = { kind: "ok"; text: string; file: string } | { kind: "ignored"; file: string } | { kind: "none" };

/** 폴더(상대 경로)의 AGENTS.md 를 읽는다. .agentignore 대상이면 읽지 않는다. */
export function readAgentsMdAt(fs: ProjectFs, dirRel: string): ReadAgentsMd {
  const rel = dirRel === "" ? AGENTS_MD : `${dirRel}/${AGENTS_MD}`;
  let abs: string;
  try {
    abs = fs.resolve(rel, "read").abs;
  } catch (error) {
    if (error instanceof PathError && error.code === "ignored") return { kind: "ignored", file: rel };
    return { kind: "none" };
  }
  if (!existsSync(abs)) return { kind: "none" };
  const decoded = decodeText(readFileSync(abs));
  if (decoded.binary) return { kind: "none" };
  return { kind: "ok", text: decoded.text.replace(/\r\n/g, "\n"), file: rel };
}

export interface PreparedAgentsMd {
  text: string;
  /** 나머지 절을 요약했다 */
  summarized: boolean;
  /** 원문이 상한을 넘었다 */
  overLimit: boolean;
  /** 원문으로 둔 절만으로 상한을 넘었다(그래도 줄이지 않는다) */
  keptOverLimit: boolean;
  /** 요약 캐시 파일 */
  summaryFile?: string;
  /** 요약에 실패해 앞부분만 실었다 */
  summaryError?: string;
}

export type Summarizer = (body: string, maxChars: number) => Promise<string>;

/** 요약 앞에 붙이는 표시. 모델이 원문이 아님을 알게 한다 */
const SUMMARY_NOTE = "(아래는 상한 때문에 요약한 규칙이다. 원문은 그 폴더의 AGENTS.md 에 있다.)";
const DROPPED_NOTE = "(나머지 규칙은 상한 때문에 싣지 않았다. 필요하면 read_file 로 AGENTS.md 를 읽어라.)";
/** 요약할 자리가 이보다 작으면 요약하지 않는다 */
const MIN_SUMMARY_CHARS = 200;

/**
 * 상한(limit, 글자 수) 안으로 맞춘다. 금지 절(keepHeadings)은 원문 그대로, 나머지(머리말·다른 절)는 요약한다.
 * 요약은 (나머지 원문, 상한) 해시로 cacheDir 에 둔다 — 같은 파일이면 요약이 바뀌지 않는다.
 */
export async function prepareAgentsMd(input: {
  text: string;
  limit: number;
  keepHeadings: readonly string[];
  cacheDir: string;
  summarize: Summarizer;
}): Promise<PreparedAgentsMd> {
  const { text, limit } = input;
  if (text.length <= limit) return { text, summarized: false, overLimit: false, keptOverLimit: false };

  const { preamble, sections } = splitSections(text);
  const kept = sections.filter((s) => isKeptHeading(s.heading, input.keepHeadings));
  const rest = [preamble, ...sections.filter((s) => !kept.includes(s)).map((s) => s.text)].filter((t) => t !== "").join("\n\n");
  const keptText = kept.map((s) => s.text).join("\n\n");
  const room = limit - keptText.length - SUMMARY_NOTE.length - 4;
  const keptOverLimit = keptText.length > limit;

  if (rest === "") return { text: keptText, summarized: false, overLimit: true, keptOverLimit };
  if (room < MIN_SUMMARY_CHARS) {
    return { text: [DROPPED_NOTE, keptText].join("\n\n"), summarized: false, overLimit: true, keptOverLimit };
  }

  const key = createHash("sha256").update(JSON.stringify({ v: 1, rest, room })).digest("hex").slice(0, 32);
  const summaryFile = path.join(input.cacheDir, `${key}.md`);
  let summary: string;
  if (existsSync(summaryFile)) {
    summary = readFileSync(summaryFile, "utf8");
  } else {
    try {
      summary = (await input.summarize(rest, room)).trim();
    } catch (error) {
      const head = `${rest.slice(0, Math.max(0, room - DROPPED_NOTE.length - 2))}\n${DROPPED_NOTE}`;
      return {
        text: [head, keptText].filter((t) => t !== "").join("\n\n"),
        summarized: false,
        overLimit: true,
        keptOverLimit,
        summaryError: (error as Error).message,
      };
    }
    if (summary.length > room) summary = summary.slice(0, room);
    mkdirSync(input.cacheDir, { recursive: true });
    writeFileSync(summaryFile, summary, "utf8");
  }
  return {
    text: [`${SUMMARY_NOTE}\n${summary}`, keptText].filter((t) => t !== "").join("\n\n"),
    summarized: true,
    overLimit: true,
    keptOverLimit,
    summaryFile,
  };
}

/** 모델에게 보내는 요약 요청 */
export function summaryPrompt(body: string, maxChars: number): string {
  return [
    `다음은 프로젝트 규칙 파일(AGENTS.md)의 일부다. ${maxChars}자 이내의 한국어 목록으로 줄여라.`,
    "명령·경로·파일 이름·버전·금지 사항은 원문 그대로 남기고, 설명과 예시는 뺀다. 요약만 출력한다.",
    "",
    "-----",
    body,
  ].join("\n");
}

/** 대화에 덧붙이는 서브 프로젝트 규칙 메시지 */
export function subprojectRulesMessage(entries: readonly { file: string; text: string }[]): string {
  const parts = entries.map((e) => `# 서브 프로젝트 규칙(${e.file})\n${e.text}`);
  return [
    "아래는 지금 다루는 서브 프로젝트의 규칙이다. 루트 규칙과 충돌하면 더 가까운 폴더의 규칙을 따른다.",
    "",
    parts.join("\n\n"),
  ].join("\n");
}
