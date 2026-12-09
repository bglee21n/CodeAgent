/**
 * codeagent usage — 이번 달(또는 --month) 모델 호출량·비용(5단계 M35). 장부(usage/<YYYY-MM>.jsonl)를 읽기만 한다.
 */
import { UsageLedger, agentDirs, describeTotals, formatCost, loadSettings, monthOf, settingsFile } from "@codeagent/core";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";

export const USAGE_USAGE = "사용법: codeagent usage [--month YYYY-MM]  모델 호출량·비용(외부 모델·월 한도 포함)";

export function usageCommand(args: readonly string[], io: CliIo): number {
  const parsed = parseArgs(args, ["month"]);
  const month = parsed.ok ? (parsed.values.get("month") ?? monthOf()) : "";
  if (!parsed.ok || parsed.positionals.length > 0 || !/^\d{4}-\d{2}$/.test(month)) {
    io.err(parsed.ok ? USAGE_USAGE : parsed.error);
    return 2;
  }
  const dirs = agentDirs();
  const ledger = new UsageLedger(dirs.dataDir);
  const s = ledger.summary(month);
  io.out(`${month} 호출량`);
  io.out(`  전체: ${describeTotals(s.all)}`);
  io.out(`  외부(상용): ${describeTotals(s.external)}`);
  const models = Object.entries(s.byModel).sort(([a], [b]) => a.localeCompare(b));
  if (models.length > 0) io.out("  모델별:");
  for (const [id, t] of models) io.out(`    ${id}: ${describeTotals(t)}`);
  if (s.skipped > 0) io.out(`  (깨진 줄 ${s.skipped}개는 건너뛰었습니다)`);
  let limit;
  try {
    limit = loadSettings(settingsFile(dirs)).settings.commercial.monthlyLimit;
  } catch {
    limit = undefined;
  }
  if (limit !== undefined) {
    const spent = s.external.costs[limit.currency] ?? 0;
    const pct = Math.min(999, Math.round((spent / limit.amount) * 100));
    io.out(`  월 한도: ${formatCost(spent, limit.currency)} / ${formatCost(limit.amount, limit.currency)} (${pct}%)${spent >= limit.amount ? " — 닿음: 외부 모델 작업을 막습니다" : ""}`);
  }
  io.out(`  장부: ${ledger.dir}`);
  return 0;
}
