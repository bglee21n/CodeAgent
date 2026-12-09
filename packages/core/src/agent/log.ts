import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";

/**
 * 비밀값 마스킹(1단계 계획 M7). 로그·화면에 남기기 전에 흔한 비밀값 모양을 가린다.
 * 완벽하지 않다 — 비밀값은 애초에 .agentignore 와 환경변수 허용 목록으로 들어오지 않게 하는 것이 먼저다.
 */
const PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:api[_-]?key|apikey|secret|token|password|passwd|pwd|access[_-]?key|client[_-]?secret)\b(\s*["']?\s*[:=]\s*["']?)[^\s"',;]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]+=*/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g,
];

export function maskSecrets(text: string, extra: readonly string[] = []): string {
  let out = text;
  for (const value of extra) {
    if (value.length >= 6) out = out.split(value).join("****");
  }
  for (const pattern of PATTERNS) {
    out = out.replace(pattern, (match: string, sep?: string) => {
      if (typeof sep === "string") {
        const key = match.slice(0, match.indexOf(sep));
        return `${key}${sep}****`;
      }
      return "****";
    });
  }
  return out;
}

/** 작업 하나의 단계별 로그(JSONL). 사용자 데이터 폴더의 프로젝트 logs/ 에 둔다. */
export class TaskLog {
  readonly file: string;
  private readonly secrets: string[];

  constructor(
    dir: string,
    taskId: string,
    secrets: readonly string[] = [],
  ) {
    this.secrets = [...secrets];
    mkdirSync(dir, { recursive: true });
    this.file = path.join(dir, `${taskId}.jsonl`);
  }

  /** 가리는 값 목록(외부 전송 비밀값 필터도 같은 목록을 쓴다, 5단계 M33) */
  get secretValues(): readonly string[] {
    return this.secrets;
  }

  /** 작업 중 모델을 바꾸면 새 연결의 비밀값도 가린다 */
  addSecrets(values: readonly string[]): void {
    for (const v of values) if (!this.secrets.includes(v)) this.secrets.push(v);
  }

  write(record: Record<string, unknown>): void {
    const line = maskSecrets(JSON.stringify({ time: new Date().toISOString(), ...record }), this.secrets);
    appendFileSync(this.file, `${line}\n`, "utf8");
  }
}

/** 작업 ID: 시각 + 짧은 난수(파일 이름으로 정렬된다) */
export function newTaskId(now = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-");
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}
