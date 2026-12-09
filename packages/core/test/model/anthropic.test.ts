import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import type { ModelProfile } from "../../src/config/schema.js";
import { AnthropicProvider, toAnthropicMessages } from "../../src/model/anthropic.js";
import { ModelError } from "../../src/model/errors.js";
import { createProvider } from "../../src/model/provider.js";
import { callWithTools } from "../../src/model/tools.js";
import type { ChatMessage, ModelEvent } from "../../src/model/types.js";
import { z } from "zod";
import { sseData, sseHead, startFakeServer, status, type FakeServer, type Handler } from "../helpers/fake-server.js";

const settings = parseSettings(DEFAULT_SETTINGS, "test");
const profile = settings.profiles["commercial-anthropic"] as ModelProfile;

/** Messages API 스트림(event: 줄 + data: 줄) */
function events(...items: Array<Record<string, unknown>>): Handler {
  return (res) => {
    sseHead(res);
    for (const item of items) {
      res.write(`event: ${String(item["type"])}\n`);
      sseData(res, item);
    }
    res.end();
  };
}
const start = (input = 10, cacheRead = 0) => ({ type: "message_start", message: { id: "m", usage: { input_tokens: input, cache_read_input_tokens: cacheRead, output_tokens: 1 } } });
const text = (index: number, value: string) => [
  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index, delta: { type: "text_delta", text: value } },
  { type: "content_block_stop", index },
];
const stop = (reason: string, output = 5) => [
  { type: "message_delta", delta: { stop_reason: reason }, usage: { output_tokens: output } },
  { type: "message_stop" },
];

let server: FakeServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

function provider(url: string, extra: { external?: boolean; attempts?: number } = {}): AnthropicProvider {
  return new AnthropicProvider(
    { baseUrl: url, model: "claude-x", apiKey: "anthropic-key-123456", profile, timeouts: settings.timeouts, retry: { attempts: extra.attempts ?? 1, baseDelayMs: 0, maxDelayMs: 0 }, external: extra.external ?? true },
    { sleep: () => Promise.resolve() },
  );
}

describe("toAnthropicMessages(M34)", () => {
  it("앞쪽 system 은 system 으로, 중간 system 은 사용자 글로, 같은 역할은 합치고 도구 결과는 tool_result", () => {
    const messages: ChatMessage[] = [
      { role: "system", content: "규칙1" },
      { role: "system", content: "규칙2" },
      { role: "user", content: "고쳐라" },
      { role: "assistant", content: "", toolCalls: [{ id: "t1", name: "read_file", arguments: '{"path":"a"}' }, { id: "t2", name: "read_file", arguments: "" }] },
      { role: "tool", toolCallId: "t1", name: "read_file", content: "A" },
      { role: "tool", toolCallId: "t2", name: "read_file", content: "" },
      { role: "system", content: "새 규칙" },
      { role: "assistant", content: "끝" },
    ];
    const wire = toAnthropicMessages(messages);
    expect(wire.system).toBe("규칙1\n\n규칙2");
    expect(wire.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(wire.messages[1]?.content).toEqual([
      { type: "tool_use", id: "t1", name: "read_file", input: { path: "a" } },
      { type: "tool_use", id: "t2", name: "read_file", input: {} },
    ]);
    expect(wire.messages[2]?.content).toEqual([
      { type: "tool_result", tool_use_id: "t1", content: "A" },
      { type: "tool_result", tool_use_id: "t2", content: "(출력 없음)" },
      { type: "text", text: "[시스템 알림]\n새 규칙" },
    ]);
  });

  it("첫 메시지가 user 가 아니면 채우고, 추론 블록(서명)은 맨 앞에 그대로", () => {
    const block = { type: "thinking", thinking: "생각", signature: "sig" };
    const wire = toAnthropicMessages([{ role: "assistant", content: "응", reasoningBlocks: [block] }]);
    expect(wire.messages[0]?.role).toBe("user");
    expect(wire.messages[1]?.content).toEqual([block, { type: "text", text: "응" }]);
  });
});

describe("AnthropicProvider — 가짜 공급자(M34)", () => {
  it("머리·본문(max_tokens·system 캐시·도구 정의)과 글 스트림·사용량(캐시 포함)", async () => {
    server = await startFakeServer(events(start(100, 40), ...text(0, "안녕"), ...stop("end_turn", 7)));
    const seen: ModelEvent[] = [];
    const r = await provider(server.url, { external: false }).chat(
      { messages: [{ role: "system", content: "규칙" }, { role: "user", content: "하이" }], tools: [{ name: "read_file", description: "읽기", parameters: { type: "object" } }] },
      { onEvent: (e) => seen.push(e) },
    );
    expect(r.content).toBe("안녕");
    expect(r.finishReason).toBe("stop");
    expect(r.usage).toEqual({ promptTokens: 140, completionTokens: 7, cachedPromptTokens: 40 });
    expect(seen).toContainEqual({ type: "content", delta: "안녕" });
    const request = server.requests[0];
    expect(request?.headers["x-api-key"]).toBe("anthropic-key-123456");
    expect(request?.headers["anthropic-version"]).toBe("2023-06-01");
    expect(request?.headers.authorization).toBeUndefined();
    expect(request?.body).toMatchObject({
      model: "claude-x",
      max_tokens: 32000,
      stream: true,
      system: [{ type: "text", text: "규칙", cache_control: { type: "ephemeral" } }],
      tools: [{ name: "read_file", description: "읽기", input_schema: { type: "object" }, cache_control: { type: "ephemeral" } }],
    });
    expect(request?.body["thinking"]).toBeUndefined();
  });

  it("도구 호출(input_json_delta) → callWithTools, thinking 블록은 다음 요청에 서명째 돌아간다", async () => {
    server = await startFakeServer(
      events(
        start(),
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "파일을 " } },
        { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "읽자" } },
        { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "SIG123" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "add", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"a": 1,' } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: ' "b": 2}' } },
        { type: "content_block_stop", index: 1 },
        ...stop("tool_use"),
      ),
      events(start(), ...text(0, "3"), ...stop("end_turn")),
    );
    const p = provider(server.url);
    const add = { name: "add", description: "더하기", input: z.strictObject({ a: z.number(), b: z.number() }) };
    const turn = await callWithTools(p, profile, { messages: [{ role: "user", content: "1+2" }], tools: [add], reasoning: "low" });
    expect(turn.kind).toBe("tool_calls");
    if (turn.kind !== "tool_calls") return;
    expect(turn.calls).toEqual([{ id: "toolu_1", name: "add", input: { a: 1, b: 2 } }]);
    expect(turn.response.reasoning).toBe("파일을 읽자");
    expect(turn.message.reasoningBlocks).toEqual([{ type: "thinking", thinking: "파일을 읽자", signature: "SIG123" }]);
    expect(server.requests[0]?.body["thinking"]).toEqual({ type: "enabled", budget_tokens: 2048 });

    await callWithTools(p, profile, {
      messages: [{ role: "user", content: "1+2" }, turn.message, { role: "tool", toolCallId: "toolu_1", name: "add", content: "3" }],
      tools: [add],
      reasoning: "low",
    });
    const sent = server.requests[1]?.body["messages"] as Array<{ role: string; content: unknown[] }>;
    expect(sent[1]?.content[0]).toEqual({ type: "thinking", thinking: "파일을 읽자", signature: "SIG123" });
    expect(sent[2]?.content[0]).toEqual({ type: "tool_result", tool_use_id: "toolu_1", content: "3" });
  });

  it("외부 연결이면 관문을 지난다(비밀값 가림·external_send)", async () => {
    server = await startFakeServer(events(start(), ...text(0, "ok"), ...stop("end_turn")));
    const seen: ModelEvent[] = [];
    await provider(server.url).chat({ messages: [{ role: "user", content: 'password = "hunter22" 키 anthropic-key-123456' }] }, { onEvent: (e) => seen.push(e) });
    const body = JSON.stringify(server.requests[0]?.body);
    expect(body).not.toContain("hunter22");
    expect(body).not.toContain("anthropic-key-123456");
    expect(seen.find((e) => e.type === "external_send")).toMatchObject({ total: 2 });
  });

  it("401 은 재시도 없이 키 확인 안내, 529·스트림 안 overloaded_error 는 재시도", async () => {
    server = await startFakeServer(status(401, JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } })));
    const denied = await provider(server.url, { attempts: 3 }).chat({ messages: [{ role: "user", content: "x" }] }).catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(ModelError);
    expect((denied as ModelError).message).toContain("invalid x-api-key");
    expect((denied as ModelError).message).toContain("인증 키를 확인하세요");
    expect(server.requests).toHaveLength(1);
    await server.close();

    server = await startFakeServer(status(529, "overloaded"), events(start(), { type: "error", error: { type: "overloaded_error", message: "Overloaded" } }), events(start(), ...text(0, "됨"), ...stop("end_turn")));
    const retries: ModelEvent[] = [];
    const ok = await provider(server.url, { attempts: 3 }).chat({ messages: [{ role: "user", content: "x" }] }, { onEvent: (e) => retries.push(e) });
    expect(ok.content).toBe("됨");
    expect(retries.filter((e) => e.type === "retry")).toHaveLength(2);
  });

  it("message_stop 없이 끊기면 stream_interrupted", async () => {
    server = await startFakeServer(events(start(), ...text(0, "반")));
    const error = await provider(server.url).chat({ messages: [{ role: "user", content: "x" }] }).catch((e: unknown) => e);
    expect((error as ModelError).code).toBe("stream_interrupted");
  });
});

describe("createProvider — API 형식으로 어댑터를 고른다", () => {
  it("api: anthropic 이면 AnthropicProvider, 없으면 OpenAI 호환", () => {
    const s = parseSettings(
      {
        ...DEFAULT_SETTINGS,
        models: [...DEFAULT_SETTINGS.models, { id: "claude", baseUrl: "https://api.example.com/v1", model: "claude-x", profile: "commercial-anthropic", external: true, api: "anthropic", apiKeyEnv: "K" }],
      },
      "test",
    );
    const claude = s.models.find((m) => m.id === "claude");
    const local = s.models.find((m) => m.id === "local-gemma");
    if (claude === undefined || local === undefined) throw new Error("모델 없음");
    expect(local.api).toBe("openai");
    const p = createProvider({ connection: claude, profile }, s, { K: "key-abcdef" });
    expect(p).toBeInstanceOf(AnthropicProvider);
    expect(createProvider({ connection: local, profile }, s)).not.toBeInstanceOf(AnthropicProvider);
  });
});
