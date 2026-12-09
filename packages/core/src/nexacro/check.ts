/**
 * 넥사크로 린트 검사기(4단계 M28) — 검증 단계에서 돈다(verifyCheckers: ["nexacro-lint"]). 셸을 거치지 않는다.
 * 이번 작업에서 바뀐 xfdl 만 보고, 작업 시작 내용과 비교해 **새로 생긴 오류**만 실패로 친다
 * (원래 있던 문제 때문에 작업이 실패하거나 모델이 관계없는 곳을 고치지 않게). 경고는 알리기만 한다.
 */
import { existsSync, readFileSync } from "node:fs";
import type { ProjectFs } from "../fs/project-fs.js";
import { decodeText } from "../fs/text.js";
import { formatNexacroDiagnostic, lintXfdl, newDiagnostics, type NexacroDiagnostic, type NexacroLintOptions } from "./lint.js";

export const NEXACRO_LINT = "nexacro-lint";

export const isXfdl = (rel: string): boolean => rel.toLowerCase().endsWith(".xfdl");

export interface NexacroCheckResult {
  ok: boolean;
  /** 모델·화면에 줄 글 */
  output: string;
  newErrors: number;
}

/** 작업 시작 내용(체크포인트). 없으면 undefined — 새 파일 */
export type BaselineReader = (rel: string) => Promise<Buffer | undefined>;

function decode(bytes: Buffer): string | undefined {
  const d = decodeText(bytes);
  return d.binary ? undefined : d.text;
}

/**
 * baseline 이 null 이면 작업 시작 내용을 모른다(체크포인트 꺼짐) — 이때는 모든 오류를 센다.
 */
export async function runNexacroCheck(fs: ProjectFs, files: readonly string[], baseline: BaselineReader | null, options: NexacroLintOptions = {}): Promise<NexacroCheckResult> {
  const lines: string[] = [];
  let newErrors = 0;
  let kept = 0;
  let checked = 0;
  let notes: string[] = [];
  for (const rel of files.filter(isXfdl)) {
    const abs = fs.resolve(rel, "read").abs;
    if (!existsSync(abs)) continue; // 지운 파일
    const text = decode(readFileSync(abs));
    if (text === undefined) continue;
    checked++;
    const after = lintXfdl(text, options);
    notes = after.notes;
    let before: NexacroDiagnostic[] = [];
    if (baseline !== null) {
      const old = await baseline(rel);
      const oldText = old === undefined ? undefined : decode(old);
      if (oldText !== undefined) before = lintXfdl(oldText, options).diagnostics;
    }
    const fresh = newDiagnostics(before, after.diagnostics);
    kept += after.diagnostics.length - fresh.length;
    for (const d of fresh) {
      if (d.severity === "error") newErrors++;
      lines.push(formatNexacroDiagnostic(rel, d));
    }
  }
  if (checked === 0) return { ok: true, output: "바뀐 xfdl 이 없다", newErrors: 0 };
  const head = newErrors > 0 ? `넥사크로 린트: 이번 작업에서 새로 생긴 오류 ${newErrors}개` : `넥사크로 린트: 통과(xfdl ${checked}개)`;
  const tail = [
    ...(kept > 0 ? [`원래 있던 진단 ${kept}개는 세지 않았다`] : []),
    ...(baseline === null ? ["작업 시작 내용(체크포인트)이 없어 원래 있던 오류도 센다"] : []),
    ...notes,
  ];
  return { ok: newErrors === 0, output: [head, ...lines, ...tail.map((t) => `(${t})`)].join("\n"), newErrors };
}
