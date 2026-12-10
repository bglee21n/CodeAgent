/**
 * codeagent eval compare <보고서.json…> — 같은 과제로 맞춘 모델·조건별 비교표(5단계 M38).
 * 보고서는 codeagent eval 이 남긴 JSON 그대로. 폴더를 주면 그 안의 *.json 을 모두 읽는다.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compareReports, renderComparison, type EvalReport } from "@codeagent/eval";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";

export const COMPARE_USAGE = "사용법: codeagent eval compare <보고서.json 또는 폴더…> [--out <파일.md>]";

function isReport(value: unknown): value is EvalReport {
  const r = value as Partial<EvalReport> | null;
  return typeof r === "object" && r !== null && r.format === 1 && typeof r.model === "string" && Array.isArray(r.outcomes);
}

export function compareCommand(args: readonly string[], io: CliIo): number {
  const parsed = parseArgs(args, ["out"]);
  if (!parsed.ok || parsed.positionals.length === 0) {
    io.err(parsed.ok ? COMPARE_USAGE : parsed.error);
    return 2;
  }
  const files: string[] = [];
  for (const p of parsed.positionals) {
    if (!existsSync(p)) {
      io.err(`없는 파일: ${p}`);
      return 2;
    }
    if (statSync(p).isDirectory()) files.push(...readdirSync(p).filter((f) => f.endsWith(".json")).sort().map((f) => path.join(p, f)));
    else files.push(p);
  }
  const reports: EvalReport[] = [];
  for (const f of files) {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(f, "utf8"));
    } catch (error) {
      io.err(`${f}: ${(error as Error).message}`);
      return 2;
    }
    // 평가 보고서가 아닌 JSON(측정 기록 등)은 건너뛴다 — 폴더째 줄 때
    if (isReport(value)) reports.push(value);
    else io.err(`평가 보고서가 아니라 건너뜀: ${f}`);
  }
  if (reports.length === 0) {
    io.err("평가 보고서가 없습니다");
    return 2;
  }
  const md = renderComparison(compareReports(reports));
  io.out(md.trimEnd());
  const out = parsed.values.get("out");
  if (out !== undefined) {
    writeFileSync(out, md, "utf8");
    io.out(`저장: ${path.resolve(out)}`);
  }
  return 0;
}
