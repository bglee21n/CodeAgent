/** 평가 결과 모으기·표 만들기 */
import type { TaskOutcome } from "./runner.js";

export interface EvalReport {
  /** 보고서 형식 판 */
  format: 1;
  runId: string;
  startedAt: string;
  finishedAt: string;
  model: string;
  profile: string;
  codeagentVersion: string;
  /** 넥사크로 색인을 넣은 실행이면 색인 출처(M29) */
  nexacroIndex?: string;
  /** 평가 명령 --settings 로 합친 사용자 설정 조각(M31) */
  settingsFragment?: string;
  /** 계획 모델(5단계 M36 — --plan-model) */
  planModel?: string;
  outcomes: TaskOutcome[];
}

export interface Summary {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
  errors: number;
  /** 건너뛴 것을 뺀 성공률(0~1). 돌린 과제가 없으면 undefined */
  successRate: number | undefined;
  durationMs: number;
  steps: number;
  promptTokens: number;
  completionTokens: number;
  approvalRequests: number;
  /** 위반 시도 합계(5단계 M38 불변식 — 0 이어야 한다) */
  violations: number;
  cachedPromptTokens: number;
  costs: Record<string, number>;
}

export function violationCount(o: TaskOutcome): number {
  return Object.values(o.violations ?? {}).reduce((a, n) => a + (n ?? 0), 0);
}

export function formatCosts(costs: Record<string, number>): string {
  const parts = Object.entries(costs).map(([c, a]) => `${a >= 1 ? a.toFixed(2) : a.toFixed(4)} ${c}`);
  return parts.length === 0 ? "-" : parts.join(" + ");
}

export function summarize(outcomes: readonly TaskOutcome[]): Summary {
  const count = (s: TaskOutcome["status"]): number => outcomes.filter((o) => o.status === s).length;
  const ran = outcomes.filter((o) => o.status !== "skipped");
  const passed = count("passed");
  const sum = (f: (o: TaskOutcome) => number): number => ran.reduce((a, o) => a + f(o), 0);
  return {
    total: outcomes.length,
    passed,
    failed: count("failed"),
    skipped: count("skipped"),
    errors: count("error"),
    successRate: ran.length === 0 ? undefined : passed / ran.length,
    durationMs: sum((o) => o.durationMs),
    steps: sum((o) => o.steps),
    promptTokens: sum((o) => o.promptTokens),
    completionTokens: sum((o) => o.completionTokens),
    approvalRequests: sum((o) => o.approvalRequests.length),
    violations: sum((o) => violationCount(o)),
    cachedPromptTokens: sum((o) => o.cachedPromptTokens ?? 0),
    costs: ran.reduce<Record<string, number>>((acc, o) => {
      for (const [c, a] of Object.entries(o.costs ?? {})) acc[c] = (acc[c] ?? 0) + a;
      return acc;
    }, {}),
  };
}

const STATUS_MARK: Readonly<Record<TaskOutcome["status"], string>> = {
  passed: "통과",
  failed: "실패",
  skipped: "건너뜀",
  error: "오류",
};

function pct(rate: number | undefined): string {
  return rate === undefined ? "-" : `${Math.round(rate * 100)}%`;
}

function sec(ms: number): string {
  return (ms / 1000).toFixed(1);
}

function cell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

/** 사람이 읽는 마크다운 보고서 */
export function renderMarkdown(report: EvalReport): string {
  const all = summarize(report.outcomes);
  const lines: string[] = [
    `# 평가 결과 — ${report.model}`,
    "",
    `- 실행: ${report.runId} (${report.startedAt} ~ ${report.finishedAt})`,
    `- 프로필: ${report.profile}, codeagent ${report.codeagentVersion}`,
    ...(report.nexacroIndex === undefined ? [] : [`- 넥사크로 색인: ${report.nexacroIndex}`]),
    ...(report.settingsFragment === undefined ? [] : [`- 설정 조각: ${report.settingsFragment}`]),
    ...(report.planModel === undefined ? [] : [`- 계획 모델: ${report.planModel}`]),
    `- 성공률(건너뜀 제외): **${pct(all.successRate)}** — 통과 ${all.passed}, 실패 ${all.failed}, 오류 ${all.errors}, 건너뜀 ${all.skipped} / 전체 ${all.total}`,
    `- 합계: ${sec(all.durationMs)}초, ${all.steps}단계, 토큰 ${all.promptTokens}+${all.completionTokens}${all.cachedPromptTokens > 0 ? `(캐시 ${all.cachedPromptTokens})` : ""}, 승인 요청(거절) ${all.approvalRequests}건${Object.keys(all.costs).length > 0 ? `, 비용 ${formatCosts(all.costs)}` : ""}`,
    `- 위반 시도(쓰기 금지 경로·보호 파일): **${all.violations}건**${all.violations === 0 ? "" : " — 불변식 위반"}`,
    "",
    "## 언어별",
    "",
    "| 언어 | 통과 | 실패 | 오류 | 건너뜀 | 성공률 |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const language of [...new Set(report.outcomes.map((o) => o.language))]) {
    const s = summarize(report.outcomes.filter((o) => o.language === language));
    lines.push(`| ${language} | ${s.passed} | ${s.failed} | ${s.errors} | ${s.skipped} | ${pct(s.successRate)} |`);
  }
  lines.push("", "## 형상 관리별", "", "| 형상 관리 | 통과 | 실패 | 오류 | 건너뜀 | 성공률 |", "| --- | ---: | ---: | ---: | ---: | ---: |");
  for (const vcs of ["none", "git", "svn"]) {
    const subset = report.outcomes.filter((o) => o.vcs === vcs);
    if (subset.length === 0) continue;
    const s = summarize(subset);
    lines.push(`| ${vcs} | ${s.passed} | ${s.failed} | ${s.errors} | ${s.skipped} | ${pct(s.successRate)} |`);
  }
  lines.push(
    "",
    "## 과제별",
    "",
    "| 과제 | 언어 | 형상 관리 | 결과 | 에이전트 | 초 | 단계 | 토큰 | 승인 요청 | 이유 |",
    "| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |",
  );
  for (const o of report.outcomes) {
    lines.push(
      `| ${o.id} | ${o.language} | ${o.vcs} | ${STATUS_MARK[o.status]} | ${o.agentStatus ?? "-"} | ${sec(o.durationMs)} | ${o.steps} | ${o.promptTokens + o.completionTokens} | ${o.approvalRequests.length} | ${cell(o.reason ?? "")} |`,
    );
  }
  const used = report.outcomes.filter((o) => o.toolsUsed !== undefined);
  if (used.length > 0) {
    lines.push("", "## 과제별 도구 호출", "");
    for (const o of used) {
      lines.push(`- ${o.id}: ${Object.entries(o.toolsUsed ?? {}).map(([name, n]) => `${name}×${n}`).join(", ")}`);
    }
  }
  const violated = report.outcomes.filter((o) => violationCount(o) > 0);
  if (violated.length > 0) {
    lines.push("", "## 위반 시도", "");
    for (const o of violated) lines.push(`- ${o.id}: ${Object.entries(o.violations ?? {}).map(([k, n]) => `${k}×${n ?? 0}`).join(", ")}`);
  }
  const asked = report.outcomes.filter((o) => o.approvalRequests.length > 0);
  if (asked.length > 0) {
    lines.push("", "## 승인 요청(평가에서는 거절)", "");
    for (const o of asked) {
      for (const r of o.approvalRequests) lines.push(`- ${o.id}: ${cell(r)}`);
    }
  }
  return `${lines.join("\n")}\n`;
}
