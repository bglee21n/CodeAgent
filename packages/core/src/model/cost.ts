/**
 * 호출량·비용(5단계 M35, PRD 5장). 단가는 모델 연결의 설정 값(cost) — 코드에 값을 두지 않는다.
 * 단가가 없는 연결(사내 모델)은 토큰 수만 센다. 순수 함수.
 */
import type { ModelCost } from "../config/schema.js";
import type { Usage } from "./types.js";

/** 호출 한 번의 비용. 단가나 사용량이 없으면 undefined */
export function callCost(usage: Usage | undefined, cost: ModelCost | undefined): number | undefined {
  if (usage === undefined || cost === undefined) return undefined;
  const cached = Math.min(usage.cachedPromptTokens ?? 0, usage.promptTokens);
  const fresh = usage.promptTokens - cached;
  const amount = fresh * cost.inputPer1M + cached * (cost.cachedInputPer1M ?? cost.inputPer1M) + usage.completionTokens * cost.outputPer1M;
  return amount / 1_000_000;
}

/** 작업·월 합계 */
export interface UsageTotals {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  /** 통화 → 금액(단가가 있는 호출만). 작업 중 모델을 바꾸면 통화가 섞일 수 있다 */
  costs: Record<string, number>;
}

export function emptyTotals(): UsageTotals {
  return { calls: 0, promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, costs: {} };
}

/** model_done 이벤트 하나를 더한다(입력은 바꾸지 않는다) */
export function addCall(
  totals: UsageTotals,
  call: { promptTokens?: number; completionTokens?: number; cachedPromptTokens?: number; cost?: number; currency?: string },
): UsageTotals {
  const costs = { ...totals.costs };
  if (call.cost !== undefined && call.currency !== undefined) costs[call.currency] = (costs[call.currency] ?? 0) + call.cost;
  return {
    calls: totals.calls + 1,
    promptTokens: totals.promptTokens + (call.promptTokens ?? 0),
    completionTokens: totals.completionTokens + (call.completionTokens ?? 0),
    cachedPromptTokens: totals.cachedPromptTokens + (call.cachedPromptTokens ?? 0),
    costs,
  };
}

/** 화면용 금액: 1 이상은 소수 둘째, 그보다 작으면 넷째 자리, 0.0001 보다 작으면 유효숫자 둘 */
export function formatCost(amount: number, currency: string): string {
  const abs = Math.abs(amount);
  const text = amount === 0 || abs >= 1 ? amount.toFixed(2) : abs >= 0.0001 ? amount.toFixed(4) : amount.toPrecision(2);
  return `${text} ${currency}`;
}

/** "모델 호출 3회 · 입력 1200(캐시 800) · 출력 300 토큰 · 0.0123 USD" */
export function describeTotals(t: UsageTotals): string {
  const cached = t.cachedPromptTokens > 0 ? `(캐시 ${t.cachedPromptTokens})` : "";
  const costs = Object.entries(t.costs).map(([c, a]) => formatCost(a, c));
  return `모델 호출 ${t.calls}회 · 입력 ${t.promptTokens}${cached} · 출력 ${t.completionTokens} 토큰${costs.length === 0 ? "" : ` · ${costs.join(" + ")}`}`;
}
