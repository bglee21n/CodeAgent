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
  | { type: "format_retry"; attempt: number; reason: string };

export interface ChatOptions {
  signal?: AbortSignal;
  onEvent?: (event: ModelEvent) => void;
}

export interface ModelProvider {
  chat(request: ChatRequest, options?: ChatOptions): Promise<ChatResponse>;
}
