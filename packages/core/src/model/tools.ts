/**
 * 도구 호출 한 턴(PRD 15.2).
 *
 * - native: 서버의 도구 호출 기능을 쓴다.
 * - json_text: 도구 목록과 응답 형식을 시스템 메시지로 알리고, JSON 객체 하나를 받아 검증한다(작은 모델용).
 *
 * 두 모드 모두 도구 이름과 인자를 zod 스키마로 검증하고, 틀리면 오류를 붙여 프로필의 toolCallRetries 만큼
 * 다시 묻는다. 다시 묻는 데 쓴 메시지는 돌려주는 대화에 남기지 않는다(작은 모델의 컨텍스트를 아낀다).
 * 대화(transcript)는 모드와 무관하게 같은 형식(assistant.toolCalls + tool 메시지)으로 쌓는다.
 */
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ModelProfile, ReasoningLevel } from "../config/schema.js";
import { ModelError } from "./errors.js";
import type { ChatMessage, ChatOptions, ChatResponse, ModelProvider, ToolCall, ToolDefinition } from "./types.js";

export interface ToolSpec<I = unknown> {
  name: string;
  description: string;
  input: z.ZodType<I>;
  /**
   * 모델에 싣는 인자 JSON Schema(MCP 도구처럼 바깥에서 받은 것, 4단계 M26). 있으면 input 대신 이것을 싣고,
   * input 은 받은 인자의 기본 검사만 한다(자세한 검증은 그 도구 서버가 한다).
   */
  parameters?: Record<string, unknown>;
}

export function toToolDefinition(spec: ToolSpec): ToolDefinition {
  if (spec.parameters !== undefined) return { name: spec.name, description: spec.description, parameters: spec.parameters };
  const schema = z.toJSONSchema(spec.input) as Record<string, unknown>;
  delete schema["$schema"];
  return { name: spec.name, description: spec.description, parameters: schema };
}

export interface ValidatedCall {
  id: string;
  name: string;
  input: unknown;
}

type AssistantMessage = Extract<ChatMessage, { role: "assistant" }>;

export type ModelTurn =
  | { kind: "tool_calls"; calls: ValidatedCall[]; message: AssistantMessage; response: ChatResponse }
  | { kind: "answer"; text: string; message: AssistantMessage; response: ChatResponse };

export interface TurnRequest {
  messages: readonly ChatMessage[];
  tools: readonly ToolSpec[];
  reasoning?: ReasoningLevel;
}

type Checked = { ok: true; input: unknown } | { ok: false; error: string };

function checkCall(name: string, argumentsText: string, specs: ReadonlyMap<string, ToolSpec>): Checked {
  const spec = specs.get(name);
  if (spec === undefined) {
    return { ok: false, error: `없는 도구 '${name}' (있는 도구: ${[...specs.keys()].join(", ")})` };
  }
  let args: unknown;
  try {
    args = argumentsText.trim() === "" ? {} : JSON.parse(argumentsText);
  } catch {
    return { ok: false, error: `${name}: 인자가 JSON 이 아닙니다` };
  }
  const result = spec.input.safeParse(args);
  if (result.success) return { ok: true, input: result.data };
  const issues = result.error.issues.map((i) => `${i.path.length > 0 ? i.path.join(".") : "(인자)"}: ${i.message}`);
  return { ok: false, error: `${name}: 인자 오류 — ${issues.join("; ")}` };
}

const FORMAT_RULES = [
  "반드시 JSON 객체 하나만 출력한다. 다른 글이나 코드 블록 표시를 붙이지 않는다.",
  '- 도구를 쓸 때: {"tool": "<도구 이름>", "arguments": { ... }}',
  '- 작업을 끝내고 답할 때: {"answer": "<사용자에게 보낼 답>"}',
  "한 번에 도구 하나만 호출한다. 도구 결과는 다음 사용자 메시지로 전달된다.",
].join("\n");

export function jsonTextInstruction(tools: readonly ToolSpec[]): string {
  const lines = ["## 응답 형식", FORMAT_RULES, "", "## 사용할 수 있는 도구"];
  for (const tool of tools) {
    const definition = toToolDefinition(tool);
    lines.push(`### ${tool.name}`, tool.description, `arguments JSON Schema: ${JSON.stringify(definition.parameters)}`);
  }
  return lines.join("\n");
}

/** 공통 대화 형식을 json_text 모드의 메시지로 바꾼다. 도구 안내는 앞쪽 시스템 메시지 바로 뒤(고정 위치)에 둔다. */
export function toJsonTextMessages(messages: readonly ChatMessage[], tools: readonly ToolSpec[]): ChatMessage[] {
  const converted = messages.map((m): ChatMessage => {
    if (m.role === "assistant" && m.toolCalls !== undefined && m.toolCalls.length > 0) {
      const content = m.toolCalls
        .map((c) => {
          let args: unknown;
          try {
            args = JSON.parse(c.arguments);
          } catch {
            args = c.arguments;
          }
          return JSON.stringify({ tool: c.name, arguments: args });
        })
        .join("\n");
      return { role: "assistant", content };
    }
    if (m.role === "tool") return { role: "user", content: `도구 결과 (${m.name}):\n${m.content}` };
    return m;
  });
  // 프리픽스 순서(PRD 6장): 시스템 프롬프트 → 도구 정의 → 루트 AGENTS.md·참조 자료. 첫 시스템 메시지 바로 뒤에 둔다
  const insertAt = converted[0]?.role === "system" ? 1 : 0;
  converted.splice(insertAt, 0, { role: "system", content: jsonTextInstruction(tools) });
  return converted;
}

type JsonTurn = { ok: true; answer: string } | { ok: true; call: ValidatedCall } | { ok: false; error: string };

export function parseJsonTurn(text: string, specs: ReadonlyMap<string, ToolSpec>): JsonTurn {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return { ok: false, error: "JSON 객체가 없습니다" };
  let value: unknown;
  try {
    value = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { ok: false, error: "JSON 으로 해석할 수 없습니다" };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, error: "JSON 객체가 아닙니다" };
  }
  const object = value as Record<string, unknown>;
  if (typeof object["tool"] === "string") {
    const args = object["arguments"] ?? {};
    const checked = checkCall(object["tool"], JSON.stringify(args), specs);
    if (!checked.ok) return checked;
    return { ok: true, call: { id: `call_${randomUUID().slice(0, 8)}`, name: object["tool"], input: checked.input } };
  }
  if (typeof object["answer"] === "string") return { ok: true, answer: object["answer"] };
  return { ok: false, error: '"tool" 또는 "answer" 키가 필요합니다' };
}

function assistantMessage(
  content: string,
  toolCalls: ToolCall[],
  response: ChatResponse,
  profile: ModelProfile,
): AssistantMessage {
  const message: AssistantMessage = { role: "assistant", content };
  if (toolCalls.length > 0) message.toolCalls = toolCalls;
  if (profile.keepReasoning && response.reasoning !== "") message.reasoning = response.reasoning;
  // 공급자가 돌려받아야 하는 블록(서명 포함)은 keepReasoning 과 상관없이 싣는다
  if (response.reasoningBlocks !== undefined && response.reasoningBlocks.length > 0) message.reasoningBlocks = response.reasoningBlocks;
  return message;
}

export async function callWithTools(
  provider: ModelProvider,
  profile: ModelProfile,
  request: TurnRequest,
  options: ChatOptions = {},
): Promise<ModelTurn> {
  const specs = new Map(request.tools.map((t) => [t.name, t]));
  const definitions = request.tools.map(toToolDefinition);
  const reasoning = request.reasoning !== undefined ? { reasoning: request.reasoning } : {};
  let feedback: ChatMessage[] = [];

  for (let attempt = 0; ; attempt++) {
    const messages = [...request.messages, ...feedback];
    let problem: string;
    let retryMessages: ChatMessage[];

    if (profile.toolCallMode === "native") {
      const response = await provider.chat({ messages, tools: definitions, ...reasoning }, options);
      if (response.toolCalls.length === 0) {
        return { kind: "answer", text: response.content, message: assistantMessage(response.content, [], response, profile), response };
      }
      const checked = response.toolCalls.map((c) => checkCall(c.name, c.arguments, specs));
      if (checked.every((c) => c.ok)) {
        const calls = response.toolCalls.map((c, i) => ({ id: c.id, name: c.name, input: (checked[i] as { input: unknown }).input }));
        return { kind: "tool_calls", calls, message: assistantMessage(response.content, response.toolCalls, response, profile), response };
      }
      problem = checked.flatMap((c) => (c.ok ? [] : [c.error])).join(" / ");
      retryMessages = [
        {
          role: "assistant",
          content: response.content,
          toolCalls: response.toolCalls,
          ...(response.reasoningBlocks === undefined || response.reasoningBlocks.length === 0 ? {} : { reasoningBlocks: response.reasoningBlocks }),
        },
        ...response.toolCalls.map((c, i): ChatMessage => {
          const result = checked[i];
          const content =
            result === undefined || result.ok
              ? "실행하지 않음: 같은 응답의 다른 도구 호출이 잘못되어 다시 요청합니다."
              : `도구 호출 오류: ${result.error}. 스키마에 맞게 고쳐 다시 호출하세요.`;
          return { role: "tool", toolCallId: c.id, name: c.name, content };
        }),
      ];
    } else {
      const response = await provider.chat(
        { messages: toJsonTextMessages(messages, request.tools), jsonOutput: true, ...reasoning },
        options,
      );
      const parsed = parseJsonTurn(response.content, specs);
      if (parsed.ok && "answer" in parsed) {
        return { kind: "answer", text: parsed.answer, message: assistantMessage(parsed.answer, [], response, profile), response };
      }
      if (parsed.ok) {
        const call = parsed.call;
        const raw: ToolCall = { id: call.id, name: call.name, arguments: JSON.stringify(call.input) };
        return { kind: "tool_calls", calls: [call], message: assistantMessage("", [raw], response, profile), response };
      }
      problem = parsed.error;
      retryMessages = [
        { role: "assistant", content: response.content },
        { role: "user", content: `형식 오류: ${problem}\n${FORMAT_RULES}` },
      ];
    }

    if (attempt >= profile.toolCallRetries) {
      throw new ModelError("tool_format", `도구 호출 형식 오류(다시 묻기 ${attempt}회 후): ${problem}`);
    }
    options.onEvent?.({ type: "format_retry", attempt: attempt + 1, reason: problem });
    feedback = [...feedback, ...retryMessages];
  }
}
