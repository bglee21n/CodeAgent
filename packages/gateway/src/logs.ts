/**
 * 접속·사용량 로그(날짜별 JSONL). 프롬프트·응답 내용과 토큰은 남기지 않는다 — 소스 코드가 서버 로그에 쌓이지 않게.
 */
import { appendFileSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";

export interface UsageRecord {
  time: string;
  user: string;
  model: string;
  stream: boolean;
  /** ok · upstream_error(상류 4xx/5xx) · client_closed · queue_cancelled · error */
  status: string;
  httpStatus?: number;
  promptTokens?: number;
  completionTokens?: number;
  queueMs: number;
  processMs: number;
}

export interface AccessRecord {
  time: string;
  ip: string;
  user?: string;
  method: string;
  path: string;
  status: number;
  ms: number;
}

const FILE = /^(usage|access)-(\d{4}-\d{2}-\d{2})\.jsonl$/;

export class GatewayLogs {
  constructor(
    readonly dir: string,
    private readonly retentionDays: number,
    private readonly now: () => Date = () => new Date(),
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** 로컬 날짜(운영자가 보는 날짜) */
  private day(date: Date): string {
    const y = date.getFullYear();
    const m = String(date.getMonth() + 1).padStart(2, "0");
    const d = String(date.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }

  file(kind: "usage" | "access", date: Date = this.now()): string {
    return path.join(this.dir, `${kind}-${this.day(date)}.jsonl`);
  }

  usage(record: Omit<UsageRecord, "time">): void {
    this.append("usage", { time: this.now().toISOString(), ...record });
  }

  access(record: Omit<AccessRecord, "time">): void {
    this.append("access", { time: this.now().toISOString(), ...record });
  }

  private append(kind: "usage" | "access", record: object): void {
    try {
      appendFileSync(this.file(kind), `${JSON.stringify(record)}\n`, "utf8");
    } catch {
      // 로그를 못 써도 요청은 처리한다
    }
  }

  /** 보존 일수가 지난 로그 파일을 지운다. 지운 파일 수 */
  prune(): number {
    const cutoff = new Date(this.now().getTime() - this.retentionDays * 86_400_000);
    const keepFrom = this.day(cutoff);
    let removed = 0;
    for (const name of readdirSync(this.dir)) {
      const m = FILE.exec(name);
      if (m?.[2] !== undefined && m[2] < keepFrom) {
        rmSync(path.join(this.dir, name), { force: true });
        removed++;
      }
    }
    return removed;
  }
}
