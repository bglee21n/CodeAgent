import type { ReasoningLevel } from "../config/schema.js";

export interface ToolCall {
  id: string;
  name: string;
  /** 모델이 낸 인자 JSON 원문 */
  arguments: string;
}

export type ChatMessage =
  | { role: "system"; content: string }
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: ToolCall[]; reasoning?: string }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  messages: readonly ChatMessage[];
  tools?: readonly ToolDefinition[];
  /** 없으면 프로필의 기본 추론 강도 */
  reasoning?: ReasoningLevel;
  /** JSON 객체 하나만 내도록 강제(json_text 모드) */
  jsonOutput?: boolean;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
}

export interface ChatResponse {
  content: string;
  /** 추론 내용. 로그용이며 기본적으로 다음 턴에 넣지 않는다(PRD 5장). */
  reasoning: string;
  toolCalls: ToolCall[];
  finishReason: string | null;
  usage: Usage | undefined;
}

export type ModelEvent =
  | { type: "content"; delta: string }
  | { type: "reasoning"; delta: string }
  | { type: "retry"; attempt: number; delayMs: number; reason: string }
  /** 게이트웨이 대기 순번(PRD 15.1 queue/status). position 0 은 대기가 끝나 처리가 시작됐다는 뜻 */
  | { type: "queue"; position: number; ahead: number }
  | { type: "format_retry"; attempt: number; reason: string }
  /** 외부(상용) 공급자로 보냈다(5단계 M33): 본문 크기와 가린 수(종류별). 가린 값은 싣지 않는다 */
  | { type: "external_send"; bytes: number; redacted: Partial<Record<string, number>>; total: number };

export interface ChatOptions {
  signal?: AbortSignal;
  onEvent?: (event: ModelEvent) => void;
  /** 외부 공급자로 보낼 때 정확히 일치하면 가릴 값(작업 로그 마스킹 목록과 같다, 5단계 M33) */
  secrets?: readonly string[];
}

export interface ModelProvider {
  /** 로그·이벤트에서 가릴 값(인증 토큰). 에이전트가 작업 로그 마스킹에 더한다. */
  readonly secrets?: readonly string[];
  chat(request: ChatRequest, options?: ChatOptions): Promise<ChatResponse>;
}
