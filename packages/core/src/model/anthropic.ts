/**
 * Anthropic Messages API 어댑터(5단계 M34). SDK 없이 HTTP 로 부른다(반입물 크기·의존성 — 4단계 MCP 와 같다).
 * 연결·시간 제한·재시도·외부 전송 관문(model/external.ts)은 OpenAICompatibleProvider 와 같은 코드를 쓰고,
 * 요청 본문·머리·스트림 조각 해석만 이 형식으로 바꾼다. 공급자는 바뀔 수 있다 — 형식이 맞으면 모델 연결
 * (api: "anthropic")을 등록해 쓴다.
 *
 * 형식 차이:
 *   - system 은 맨 위 한 칸. 대화 중간의 system 메시지(규칙 알림 등)는 사용자 글로 넣는다.
 *   - 도구 결과는 user 메시지의 tool_result 블록, 같은 역할이 이어지면 한 메시지로 합친다.
 *   - 추론 강도는 프로필의 thinking 예산. thinking 블록(서명)은 다음 요청에 그대로 돌려준다(reasoningBlocks).
 *   - 시스템 프롬프트와 도구 정의는 프롬프트 캐시(cache_control)에 둔다 — 매 단계 같은 앞부분이다.
 */
import type { ChatMessage, ChatOptions, ChatRequest, ToolDefinition } from "./types.js";
import { ModelError } from "./errors.js";
import { OpenAICompatibleProvider, type Accumulator } from "./openai.js";

export const ANTHROPIC_VERSION = "2023-06-01";
/** 프로필 params 에 max_tokens 가 없을 때 */
export const DEFAULT_MAX_TOKENS = 8192;

type Block = Record<string, unknown>;
interface WireMessage {
  role: "user" | "assistant";
  content: Block[];
}

function parseInput(args: string): unknown {
  if (args.trim() === "") return {};
  try {
    return JSON.parse(args) as unknown;
  } catch {
    // 모델이 낸 인자가 JSON 이 아니면 그대로 보여 준다(형식 오류는 callWithTools 가 이미 되묻는다)
    return { _raw: args };
  }
}

/** 공통 메시지 → Messages API(system 따로, 같은 역할 합치기, 첫 메시지는 user) */
export function toAnthropicMessages(messages: readonly ChatMessage[]): { system: string; messages: WireMessage[] } {
  const system: string[] = [];
  const out: WireMessage[] = [];
  let leading = true;
  const push = (role: WireMessage["role"], blocks: Block[]): void => {
    if (blocks.length === 0) return;
    const last = out.at(-1);
    if (last !== undefined && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "system" && leading) {
      system.push(m.content);
      continue;
    }
    leading = false;
    switch (m.role) {
      case "system":
        push("user", [{ type: "text", text: `[시스템 알림]\n${m.content}` }]);
        break;
      case "user":
        push("user", [{ type: "text", text: m.content === "" ? "(빈 지시)" : m.content }]);
        break;
      case "tool":
        push("user", [{ type: "tool_result", tool_use_id: m.toolCallId, content: m.content === "" ? "(출력 없음)" : m.content }]);
        break;
      case "assistant": {
        const blocks: Block[] = [...((m.reasoningBlocks ?? []) as Block[])];
        if (m.content.trim() !== "") blocks.push({ type: "text", text: m.content });
        for (const c of m.toolCalls ?? []) blocks.push({ type: "tool_use", id: c.id, name: c.name, input: parseInput(c.arguments) });
        if (!blocks.some((b) => b["type"] === "text" || b["type"] === "tool_use")) blocks.push({ type: "text", text: "(빈 응답)" });
        push("assistant", blocks);
        break;
      }
    }
  }
  if (out[0]?.role !== "user") out.unshift({ role: "user", content: [{ type: "text", text: "(시작)" }] });
  return { system: system.join("\n\n"), messages: out };
}

function toAnthropicTools(tools: readonly ToolDefinition[]): Block[] {
  const wire: Block[] = tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  // 도구 정의 끝에 캐시 표시 — 시스템 프롬프트·도구가 매 단계 같은 앞부분이다
  const last = wire.at(-1);
  if (last !== undefined) last["cache_control"] = { type: "ephemeral" };
  return wire;
}

const STOP_REASONS: Record<string, string> = { tool_use: "tool_calls", end_turn: "stop", stop_sequence: "stop", max_tokens: "length", pause_turn: "stop", refusal: "stop" };

export class AnthropicProvider extends OpenAICompatibleProvider {
  protected override endpointPath(): string {
    return "/messages";
  }

  protected override requestHeaders(): Record<string, string> {
    const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream", "anthropic-version": ANTHROPIC_VERSION };
    if (this.config.apiKey !== undefined) headers["x-api-key"] = this.config.apiKey;
    return headers;
  }

  override buildBody(request: ChatRequest): Record<string, unknown> {
    const { profile } = this.config;
    const level = request.reasoning ?? profile.reasoning.default;
    const levelParams = profile.reasoning.levels[level];
    if (levelParams === undefined) {
      throw new ModelError("unsupported_reasoning", `이 모델 프로필은 추론 강도 '${level}' 을(를) 지원하지 않습니다`);
    }
    const { system, messages } = toAnthropicMessages(request.messages);
    const body: Record<string, unknown> = {
      max_tokens: DEFAULT_MAX_TOKENS,
      ...profile.params,
      ...levelParams,
      model: this.config.model,
      stream: true,
      messages,
    };
    if (system !== "") body["system"] = [{ type: "text", text: system, cache_control: { type: "ephemeral" } }];
    if (request.tools !== undefined && request.tools.length > 0) body["tools"] = toAnthropicTools(request.tools);
    // Messages API 에는 JSON 강제 옵션이 없다 — json_text 모드는 프롬프트 형식 규칙과 검증으로 간다
    return body;
  }

  protected override applyChunk(data: string, acc: Accumulator, options: ChatOptions): boolean {
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      throw new ModelError("bad_response", `해석할 수 없는 응답 조각: ${data.slice(0, 200)}`);
    }
    const index = typeof event["index"] === "number" ? event["index"] : -1;
    switch (event["type"]) {
      case "message_start": {
        const usage = ((event["message"] as Block | undefined)?.["usage"] ?? {}) as Record<string, unknown>;
        const num = (k: string): number => (typeof usage[k] === "number" ? usage[k] : 0);
        const cached = num("cache_read_input_tokens");
        acc.usage = {
          promptTokens: num("input_tokens") + cached + num("cache_creation_input_tokens"),
          completionTokens: num("output_tokens"),
          ...(cached > 0 ? { cachedPromptTokens: cached } : {}),
        };
        return false;
      }
      case "content_block_start": {
        const block = (event["content_block"] ?? {}) as Block;
        if (block["type"] === "tool_use") {
          acc.calls.set(index, { id: typeof block["id"] === "string" ? block["id"] : "", name: typeof block["name"] === "string" ? block["name"] : "", arguments: "" });
        } else if (block["type"] === "thinking") {
          acc.blocks.set(index, { type: "thinking", thinking: typeof block["thinking"] === "string" ? block["thinking"] : "", signature: typeof block["signature"] === "string" ? block["signature"] : "" });
        } else if (block["type"] === "redacted_thinking") {
          acc.blocks.set(index, { ...block });
        } else if (block["type"] === "text" && typeof block["text"] === "string" && block["text"] !== "") {
          acc.content += block["text"];
          options.onEvent?.({ type: "content", delta: block["text"] });
        }
        return false;
      }
      case "content_block_delta": {
        const delta = (event["delta"] ?? {}) as Block;
        const text = (k: string): string => (typeof delta[k] === "string" ? delta[k] : "");
        switch (delta["type"]) {
          case "text_delta":
            acc.content += text("text");
            if (text("text") !== "") options.onEvent?.({ type: "content", delta: text("text") });
            break;
          case "input_json_delta": {
            const call = acc.calls.get(index);
            if (call !== undefined) call.arguments += text("partial_json");
            break;
          }
          case "thinking_delta": {
            const block = acc.blocks.get(index);
            if (block !== undefined) block["thinking"] = `${String(block["thinking"] ?? "")}${text("thinking")}`;
            acc.reasoning += text("thinking");
            if (text("thinking") !== "") options.onEvent?.({ type: "reasoning", delta: text("thinking") });
            break;
          }
          case "signature_delta": {
            const block = acc.blocks.get(index);
            if (block !== undefined) block["signature"] = `${String(block["signature"] ?? "")}${text("signature")}`;
            break;
          }
          default:
            break;
        }
        return false;
      }
      case "message_delta": {
        const delta = (event["delta"] ?? {}) as Block;
        if (typeof delta["stop_reason"] === "string") acc.finishReason = STOP_REASONS[delta["stop_reason"]] ?? delta["stop_reason"];
        const usage = (event["usage"] ?? {}) as Block;
        if (typeof usage["output_tokens"] === "number") {
          acc.usage = { ...(acc.usage ?? { promptTokens: 0, completionTokens: 0 }), completionTokens: usage["output_tokens"] };
        }
        return false;
      }
      case "message_stop":
        acc.finishReason ??= "stop";
        return true;
      case "error": {
        const error = (event["error"] ?? {}) as Block;
        const message = typeof error["message"] === "string" ? error["message"] : JSON.stringify(error);
        // 과부하(overloaded_error)는 서버 오류로 다시 보낸다
        const status = error["type"] === "overloaded_error" ? 529 : error["type"] === "rate_limit_error" ? 429 : undefined;
        throw new ModelError("http", `모델 서버 오류${status === undefined ? "" : ` HTTP ${status}`}: ${message}`, status);
      }
      default:
        // ping·content_block_stop
        return false;
    }
  }
}
