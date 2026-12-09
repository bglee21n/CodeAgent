export type ModelErrorCode =
  /** 서버가 오류 상태 코드로 응답 */
  | "http"
  /** 연결 실패(서버 꺼짐, 주소 틀림) */
  | "network"
  /** 연결·조각 간격·전체 시간 초과 */
  | "timeout"
  /** 스트림이 끝 표시 없이 끊김 */
  | "stream_interrupted"
  /** 사용자가 취소 */
  | "aborted"
  /** 응답을 해석할 수 없음 */
  | "bad_response"
  /** 프로필에 없는 추론 강도 */
  | "unsupported_reasoning"
  /** 재시도 후에도 도구 호출 형식이 틀림 */
  | "tool_format"
  /** 외부로 보내기 전 비밀값 필터 실패 — 보내지 않았다(5단계 M33) */
  | "redaction_failed";

const RETRYABLE: ReadonlySet<ModelErrorCode> = new Set(["network", "timeout", "stream_interrupted"]);

export class ModelError extends Error {
  readonly retryable: boolean;
  /** 서버가 Retry-After 로 알려 준 재시도 간격 */
  readonly retryAfterMs?: number;

  constructor(
    readonly code: ModelErrorCode,
    message: string,
    readonly status?: number,
    options?: { cause?: unknown; retryAfterMs?: number },
  ) {
    super(message, options);
    if (options?.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    this.name = "ModelError";
    this.retryable = RETRYABLE.has(code) || (code === "http" && status !== undefined && isRetryableStatus(status));
  }
}

export function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}
