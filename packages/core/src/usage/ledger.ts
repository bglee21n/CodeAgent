/**
 * 호출량 장부(5단계 M35). 모델 호출 한 번 = 한 줄(JSONL), 사용자 데이터 폴더 usage/<YYYY-MM>.jsonl.
 * 작업 로그는 프로젝트별·작업별이라 월 합계를 내기 어렵다 — 장부는 숫자만 적는다(프롬프트·응답·경로 없음).
 * 월 한도(commercial.monthlyLimit)는 이 장부의 외부 모델 비용으로 판정한다(경고가 아니라 막기 — 결정 3).
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { ModelCost } from "../config/schema.js";
import { addCall, emptyTotals, formatCost, type UsageTotals } from "../model/cost.js";

export interface UsageEntry {
  /** ISO 시각 */
  at: string;
  /** 프로젝트 id(paths.projectId — 경로 자체는 적지 않는다) */
  project: string;
  taskId: string;
  model: string;
  external: boolean;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens?: number;
  cost?: number;
  currency?: string;
}

/** 모델 호출 계량에 쓰는 연결 정보 */
export interface ModelMeter {
  id: string;
  external: boolean;
  cost?: ModelCost;
}

export interface MonthlyLimit {
  currency: string;
  amount: number;
}

/** 로컬 시각 기준 "2026-12" */
export function monthOf(date: Date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export interface MonthSummary {
  month: string;
  all: UsageTotals;
  external: UsageTotals;
  byModel: Record<string, UsageTotals>;
  /** 줄이 깨져 건너뛴 수 */
  skipped: number;
}

export class UsageLedger {
  readonly dir: string;
  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "usage");
  }

  private file(month: string): string {
    return path.join(this.dir, `${month}.jsonl`);
  }

  record(entry: UsageEntry): void {
    mkdirSync(this.dir, { recursive: true });
    appendFileSync(this.file(monthOf(new Date(entry.at))), `${JSON.stringify(entry)}\n`, "utf8");
  }

  months(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => /^\d{4}-\d{2}\.jsonl$/.test(f))
      .map((f) => f.slice(0, 7))
      .sort();
  }

  summary(month: string = monthOf()): MonthSummary {
    const result: MonthSummary = { month, all: emptyTotals(), external: emptyTotals(), byModel: {}, skipped: 0 };
    const file = this.file(month);
    if (!existsSync(file)) return result;
    for (const line of readFileSync(file, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      let e: UsageEntry;
      try {
        e = JSON.parse(line) as UsageEntry;
      } catch {
        result.skipped++;
        continue;
      }
      if (typeof e.model !== "string" || typeof e.promptTokens !== "number") {
        result.skipped++;
        continue;
      }
      result.all = addCall(result.all, e);
      if (e.external) result.external = addCall(result.external, e);
      result.byModel[e.model] = addCall(result.byModel[e.model] ?? emptyTotals(), e);
    }
    return result;
  }

  /**
   * 외부 모델로 한 번 더 불러도 되는지. 막으면 사용자에게 보일 문장. 사내 모델은 세지 않는다.
   * 단가가 없거나 통화가 한도와 다른 외부 모델은 셀 수 없으므로 막는다(닫힌 쪽).
   */
  check(meter: ModelMeter | undefined, limit: MonthlyLimit | undefined, month: string = monthOf()): string | undefined {
    if (meter === undefined || !meter.external || limit === undefined) return undefined;
    if (meter.cost === undefined) return `월 한도(${formatCost(limit.amount, limit.currency)})가 있는데 외부 모델 ${meter.id} 에 단가(cost)가 없어 비용을 셀 수 없습니다 — 모델 연결에 cost 를 적으세요.`;
    if (meter.cost.currency !== limit.currency) return `외부 모델 ${meter.id} 의 단가 통화(${meter.cost.currency})가 월 한도 통화(${limit.currency})와 다릅니다.`;
    const spent = this.summary(month).external.costs[limit.currency] ?? 0;
    if (spent >= limit.amount) {
      return `이번 달(${month}) 외부 모델 비용이 월 한도에 닿았습니다: ${formatCost(spent, limit.currency)} / ${formatCost(limit.amount, limit.currency)}. 사내 모델로 바꾸거나 commercial.monthlyLimit 을 올리세요.`;
    }
    return undefined;
  }
}
