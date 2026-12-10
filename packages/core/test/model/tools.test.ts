import { describe, expect, it } from "vitest";
import { z } from "zod";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import type { ModelProfile } from "../../src/config/schema.js";
import { callWithTools, parseJsonTurn, toJsonTextMessages, toToolDefinition, type ToolSpec } from "../../src/model/tools.js";
import type { ChatRequest, ChatResponse, ModelEvent, ModelProvider } from "../../src/model/types.js";

const base = parseSettings(DEFAULT_SETTINGS, "test").profiles["gemma-small"] as ModelProfile;
const native: ModelProfile = { ...base, toolCallMode: "native", toolCallRetries: 2 };
const jsonText: ModelProfile = { ...base, toolCallMode: "json_text", toolCallRetries: 2 };

const add: ToolSpec<{ a: number; b: number }> = {
  name: "add",
  description: "두 수를 더한다",
  input: z.strictObject({ a: z.number(), b: z.number() }),
};
const tools = [add] as ToolSpec[];

function response(partial: Partial<ChatResponse>): ChatResponse {
  return { content: "", reasoning: "", toolCalls: [], finishReason: "stop", usage: undefined, ...partial };
}

/** 정해 둔 응답을 차례로 돌려주는 가짜 제공자 */
function scripted(...responses: ChatResponse[]): ModelProvider & { requests: ChatRequest[] } {
  const requests: ChatRequest[] = [];
  return {
    requests,
    chat: async (request) => {
      requests.push(request);
      const next = responses[Math.min(requests.length - 1, responses.length - 1)];
      if (next === undefined) throw new Error("응답 없음");
      return next;
    },
  };
}

const messages = [
  { role: "system", content: "너는 계산기다." },
  { role: "user", content: "2와 3을 더해" },
] as const;

describe("toToolDefinition", () => {
  it("zod 스키마를 JSON Schema 로 바꾼다($schema 는 뺀다)", () => {
    const definition = toToolDefinition(add as ToolSpec);
    expect(definition.parameters).toMatchObject({
      type: "object",
      properties: { a: { type: "number" }, b: { type: "number" } },
      required: ["a", "b"],
    });
    expect(definition.parameters).not.toHaveProperty("$schema");
  });
});

describe("callWithTools — native", () => {
  it("올바른 도구 호출을 검증된 입력과 함께 돌려준다", async () => {
    const provider = scripted(
      response({ toolCalls: [{ id: "c1", name: "add", arguments: '{"a":2,"b":3}' }], reasoning: "속생각", finishReason: "tool_calls" }),
    );
    const turn = await callWithTools(provider, native, { messages, tools });
    expect(turn.kind).toBe("tool_calls");
    if (turn.kind !== "tool_calls") return;
    expect(turn.calls).toEqual([{ id: "c1", name: "add", input: { a: 2, b: 3 } }]);
    expect(turn.message).toEqual({ role: "assistant", content: "", toolCalls: [{ id: "c1", name: "add", arguments: '{"a":2,"b":3}' }] });
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual(["add"]);
  });

  it("도구 호출이 없으면 답이다", async () => {
    const turn = await callWithTools(scripted(response({ content: "5입니다" })), native, { messages, tools });
    expect(turn).toMatchObject({ kind: "answer", text: "5입니다" });
  });

  it("인자가 틀리면 오류를 도구 결과로 붙여 다시 묻고, 다시 묻은 메시지는 결과에 남기지 않는다", async () => {
    const provider = scripted(
      response({ toolCalls: [{ id: "c1", name: "add", arguments: '{"a":"둘","b":3}' }] }),
      response({ toolCalls: [{ id: "c2", name: "add", arguments: '{"a":2,"b":3}' }] }),
    );
    const events: ModelEvent[] = [];
    const turn = await callWithTools(provider, native, { messages, tools }, { onEvent: (e) => events.push(e) });
    expect(turn).toMatchObject({ kind: "tool_calls", calls: [{ id: "c2", input: { a: 2, b: 3 } }] });
    const retry = provider.requests[1]?.messages ?? [];
    expect(retry).toHaveLength(4);
    expect(retry[3]).toMatchObject({ role: "tool", toolCallId: "c1" });
    expect((retry[3] as { content: string }).content).toContain("a:");
    expect(events).toEqual([expect.objectContaining({ type: "format_retry", attempt: 1 })]);
  });

  it("없는 도구 이름도 다시 묻는다", async () => {
    const provider = scripted(
      response({ toolCalls: [{ id: "c1", name: "plus", arguments: "{}" }] }),
      response({ content: "끝" }),
    );
    await expect(callWithTools(provider, native, { messages, tools })).resolves.toMatchObject({ kind: "answer" });
    expect((provider.requests[1]?.messages.at(-1) as { content: string }).content).toContain("없는 도구 'plus'");
  });

  it("다시 묻기를 다 쓰면 tool_format 오류", async () => {
    const provider = scripted(response({ toolCalls: [{ id: "c", name: "add", arguments: "not json" }] }));
    await expect(callWithTools(provider, native, { messages, tools })).rejects.toMatchObject({ code: "tool_format" });
    expect(provider.requests).toHaveLength(3);
  });

  it("keepReasoning 이면 추론 내용을 대화에 남긴다", async () => {
    const turn = await callWithTools(scripted(response({ content: "답", reasoning: "생각" })), { ...native, keepReasoning: true }, { messages, tools });
    expect(turn.message.reasoning).toBe("생각");
  });
});

describe("callWithTools — json_text", () => {
  it("도구 안내를 앞 시스템 메시지 뒤에 넣고, tools 없이 JSON 출력을 강제한다", async () => {
    const provider = scripted(response({ content: '{"tool":"add","arguments":{"a":2,"b":3}}' }));
    const turn = await callWithTools(provider, jsonText, { messages, tools });
    const request = provider.requests[0];
    expect(request?.tools).toBeUndefined();
    expect(request?.jsonOutput).toBe(true);
    expect(request?.messages.map((m) => m.role)).toEqual(["system", "system", "user"]);
    expect((request?.messages[1] as { content: string }).content).toContain("### add");
    expect(turn.kind).toBe("tool_calls");
    if (turn.kind !== "tool_calls") return;
    expect(turn.calls[0]).toMatchObject({ name: "add", input: { a: 2, b: 3 } });
    expect(turn.message.toolCalls?.[0]).toMatchObject({ name: "add", arguments: '{"a":2,"b":3}' });
  });

  it("코드 블록으로 감싼 JSON 도 읽고, answer 는 답이다", async () => {
    const turn = await callWithTools(scripted(response({ content: '```json\n{"answer":"5"}\n```' })), jsonText, { messages, tools });
    expect(turn).toMatchObject({ kind: "answer", text: "5" });
  });

  it("형식이 틀리면 형식 오류를 사용자 메시지로 붙여 다시 묻는다", async () => {
    const provider = scripted(response({ content: "5입니다" }), response({ content: '{"answer":"5"}' }));
    await expect(callWithTools(provider, jsonText, { messages, tools })).resolves.toMatchObject({ kind: "answer", text: "5" });
    const last = provider.requests[1]?.messages.at(-1);
    expect(last).toMatchObject({ role: "user" });
    expect((last as { content: string }).content).toContain("형식 오류");
  });
});

describe("toJsonTextMessages", () => {
  it("도구 호출과 결과를 JSON 텍스트와 사용자 메시지로 바꾼다", () => {
    const converted = toJsonTextMessages(
      [
        { role: "user", content: "더해" },
        { role: "assistant", content: "", toolCalls: [{ id: "c1", name: "add", arguments: '{"a":2,"b":3}' }] },
        { role: "tool", toolCallId: "c1", name: "add", content: "5" },
      ],
      tools,
    );
    expect(converted[0]).toMatchObject({ role: "system" });
    expect(converted.slice(1)).toEqual([
      { role: "user", content: "더해" },
      { role: "assistant", content: '{"tool":"add","arguments":{"a":2,"b":3}}' },
      { role: "user", content: "도구 결과 (add):\n5" },
    ]);
  });

  it("도구 정의는 시스템 프롬프트 바로 뒤, 루트 AGENTS.md 앞(PRD 6장 프리픽스 순서)", () => {
    const converted = toJsonTextMessages(
      [
        { role: "system", content: "시스템 프롬프트" },
        { role: "system", content: "프로젝트·루트 AGENTS.md" },
        { role: "user", content: "더해" },
      ],
      tools,
    );
    expect(converted.map((m) => (m.role === "system" ? m.content.slice(0, 8) : m.role))).toEqual([
      "시스템 프롬프트",
      expect.any(String),
      "프로젝트·루트 ",
      "user",
    ]);
    expect(converted[1]?.content).toContain("add");
  });
});

describe("parseJsonTurn", () => {
  const specs = new Map([[add.name, add as ToolSpec]]);
  it.each([
    ["", "JSON 객체가 없습니다"],
    ["{ 깨짐 }", "JSON 으로 해석할 수 없습니다"],
    ['{"foo":1}', '"tool" 또는 "answer"'],
    ['{"tool":"add","arguments":{"a":1}}', "b:"],
  ])("%s → 오류", (text, message) => {
    const result = parseJsonTurn(text, specs);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toContain(message);
  });
});
