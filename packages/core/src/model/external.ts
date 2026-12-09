/**
 * 외부(상용) 공급자 관문(5단계 M33). 외부 연결(models[].external)로 가는 요청은 모두 여기를 지난다:
 * 비밀값 필터(redact.ts) → 보낸 크기·가린 수 알림(external_send) → 공급자.
 * 허용 판정(M32)은 config/commercial.ts 가 모델 목록에서 이미 했다 — 여기는 보내는 내용만 본다.
 * 필터가 예외를 내면 보내지 않는다(닫힌 쪽 실패, redaction_failed — 재시도·일시 정지 없음).
 * 새 외부 어댑터(M34)도 보내기 전에 guardExternal 을 불러야 한다.
 */
import { ModelError } from "./errors.js";
import { redactMessages, type RedactionCounts } from "./redact.js";
import type { ChatRequest } from "./types.js";

export interface GuardedRequest {
  request: ChatRequest;
  counts: RedactionCounts;
  total: number;
}

/** known: 정확히 일치하면 가릴 값(모델 키·보관소 토큰·등록 도구·MCP 비밀값) */
export function guardExternal(request: ChatRequest, known: readonly string[], redact: typeof redactMessages = redactMessages): GuardedRequest {
  try {
    const r = redact(request.messages, known);
    return { request: { ...request, messages: r.messages }, counts: r.counts, total: r.total };
  } catch (error) {
    throw new ModelError("redaction_failed", `외부로 보내기 전 비밀값 필터가 실패해 보내지 않았습니다: ${error instanceof Error ? error.message : String(error)}`, undefined, { cause: error });
  }
}

/** 요청 본문의 크기(UTF-8 바이트) */
export function bodyBytes(body: unknown): number {
  return Buffer.byteLength(JSON.stringify(body), "utf8");
}
