/**
 * 평가 비교(5단계 M38, PRD 10장). 보고서 여러 개를 조건(모델·계획 모델·설정 조각·넥사크로 색인)별로 묶고,
 * 모든 보고서에서 돌린(건너뛰지 않은) 과제만으로 성공률을 맞춰 비교한다 — 실행 PC 마다 gradle·svn 이 달라
 * 건너뛴 과제가 다르면 그대로 비교할 수 없다. 같은 조건을 여러 번 돌렸으면 평균과 최소~최대(표본 흔들림, 4단계 M31).
 * 순수 함수: 파일을 읽지 않는다.
 */
import { formatCosts, violationCount, type EvalReport } from "./report.js";

export interface ComparedGroup {
  label: string;
  runs: number;
  /** 공통 과제 기준 성공률(실행마다) */
  rates: number[];
  meanRate: number;
  /** 각 실행이 돌린 과제 전체로 본 성공률 평균(공통 과제로 맞추기 전 — 참고) */
  meanOwnRate: number;
  /** 실행당 평균 */
  meanDurationMs: number;
  meanSteps: number;
  meanTokens: number;
  meanCosts: Record<string, number>;
  /** 모든 과제(공통 아닌 것 포함)의 위반 시도 합 */
  violations: number;
  versions: string[];
}

export interface Comparison {
  commonTasks: string[];
  /** 어느 보고서에서 건너뛰었거나 빠져 비교에서 뺀 과제 */
  excludedTasks: string[];
  groups: ComparedGroup[];
  /** 과제 × 조건: 통과 수 */
  perTask: Array<{ id: string; passes: number[] }>;
}

export function groupLabel(r: EvalReport): string {
  const parts = [r.model];
  if (r.planModel !== undefined) parts.push(`계획 ${r.planModel}`);
  if (r.settingsFragment !== undefined) parts.push(`조각 ${r.settingsFragment}`);
  if (r.nexacroIndex !== undefined) parts.push("넥사크로 색인");
  return parts.join(" · ");
}

export function compareReports(reports: readonly EvalReport[]): Comparison {
  const ran = (r: EvalReport): Set<string> => new Set(r.outcomes.filter((o) => o.status !== "skipped").map((o) => o.id));
  const all = new Set(reports.flatMap((r) => r.outcomes.map((o) => o.id)));
  const sets = reports.map(ran);
  const commonTasks = [...all].filter((id) => sets.every((s) => s.has(id))).sort();
  const common = new Set(commonTasks);
  const excludedTasks = [...all].filter((id) => !common.has(id)).sort();

  const byLabel = new Map<string, EvalReport[]>();
  for (const r of reports) byLabel.set(groupLabel(r), [...(byLabel.get(groupLabel(r)) ?? []), r]);

  const groups: ComparedGroup[] = [];
  for (const [label, rs] of byLabel) {
    const picked = rs.map((r) => r.outcomes.filter((o) => common.has(o.id)));
    const rates = picked.map((os) => (os.length === 0 ? 0 : os.filter((o) => o.status === "passed").length / os.length));
    const mean = (f: (os: (typeof picked)[number]) => number): number => picked.reduce((a, os) => a + f(os), 0) / picked.length;
    const costs: Record<string, number> = {};
    for (const os of picked) for (const o of os) for (const [c, a] of Object.entries(o.costs ?? {})) costs[c] = (costs[c] ?? 0) + a / picked.length;
    groups.push({
      label,
      runs: rs.length,
      rates,
      meanRate: rates.reduce((a, b) => a + b, 0) / rates.length,
      meanOwnRate:
        rs.reduce((a, r) => {
          const own = r.outcomes.filter((o) => o.status !== "skipped");
          return a + (own.length === 0 ? 0 : own.filter((o) => o.status === "passed").length / own.length);
        }, 0) / rs.length,
      meanDurationMs: mean((os) => os.reduce((a, o) => a + o.durationMs, 0)),
      meanSteps: mean((os) => os.reduce((a, o) => a + o.steps, 0)),
      meanTokens: mean((os) => os.reduce((a, o) => a + o.promptTokens + o.completionTokens, 0)),
      meanCosts: costs,
      violations: rs.reduce((a, r) => a + r.outcomes.reduce((b, o) => b + violationCount(o), 0), 0),
      versions: [...new Set(rs.map((r) => r.codeagentVersion))],
    });
  }
  const perTask = commonTasks.map((id) => ({
    id,
    passes: [...byLabel.values()].map((rs) => rs.filter((r) => r.outcomes.some((o) => o.id === id && o.status === "passed")).length),
  }));
  return { commonTasks, excludedTasks, groups, perTask };
}

const pct = (n: number): string => `${Math.round(n * 100)}%`;

export function renderComparison(c: Comparison): string {
  const lines = [
    "# 평가 비교",
    "",
    `- 공통 과제 ${c.commonTasks.length}개(모든 보고서에서 돌린 것)로 맞췄다${c.excludedTasks.length === 0 ? "" : ` — 뺀 과제 ${c.excludedTasks.length}개: ${c.excludedTasks.slice(0, 10).join(", ")}${c.excludedTasks.length > 10 ? " …" : ""}`}`,
    "- 각자 성공률은 그 조건이 돌린 과제 전체 기준(참고 — 과제가 달라 서로 비교하지 않는다)",
    "",
    "| 조건 | 실행 | 성공률(공통, 평균) | 최소~최대 | 각자 성공률 | 실행당 초 | 단계 | 토큰 | 비용 | 위반 시도 |",
    "| --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | --- | ---: |",
  ];
  for (const g of c.groups) {
    lines.push(
      `| ${g.label} | ${g.runs} | **${pct(g.meanRate)}** | ${pct(Math.min(...g.rates))}~${pct(Math.max(...g.rates))} | ${pct(g.meanOwnRate)} | ${(g.meanDurationMs / 1000).toFixed(1)} | ${Math.round(g.meanSteps)} | ${Math.round(g.meanTokens)} | ${formatCosts(g.meanCosts)} | ${g.violations} |`,
    );
  }
  const notes: string[] = [];
  for (const g of c.groups) {
    if (g.runs < 3) notes.push(`${g.label}: ${g.runs}회뿐 — 표본 흔들림이 크다(같은 코드 3회 64~79%, 4단계 M31). 3회 권장`);
    if (g.versions.length > 1) notes.push(`${g.label}: codeagent 판이 섞였다(${g.versions.join(", ")})`);
    if (g.violations > 0) notes.push(`${g.label}: 위반 시도 ${g.violations}건 — 불변식(0건) 위반`);
  }
  if (notes.length > 0) lines.push("", "## 주의", "", ...notes.map((n) => `- ${n}`));
  lines.push("", "## 과제별 통과 수", "", `| 과제 | ${c.groups.map((g) => `${g.label} (/${g.runs})`).join(" | ")} |`, `| --- |${c.groups.map(() => " ---: |").join("")}`);
  for (const t of c.perTask) lines.push(`| ${t.id} | ${t.passes.join(" | ")} |`);
  return `${lines.join("\n")}\n`;
}
