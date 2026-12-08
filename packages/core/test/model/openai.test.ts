import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import type { ModelProfile } from "../../src/config/schema.js";
import { ModelError } from "../../src/model/errors.js";
import { OpenAICompatibleProvider, parseQueueComment, parseRetryAfter } from "../../src/model/openai.js";
import type { ModelEvent } from "../../src/model/types.js";
import { delta, sse, sseData, sseHead, startFakeServer, status, type FakeServer } from "../helpers/fake-server.js";

const settings = parseSettings(DEFAULT_SETTINGS, "test");
const gemma = settings.profiles["gemma-small"] as ModelProfile;

let server: FakeServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

interface Options {
  attempts?: number;
  timeouts?: Partial<typeof settings.timeouts>;
  profile?: ModelProfile;
  url?: string;
}

function provider(url: string, options: Options = {}): { provider: OpenAICompatibleProvider; delays: number[] } {
  const delays: number[] = [];
  const p = new OpenAICompatibleProvider(
    {
      baseUrl: options.url ?? url,
      model: "test-model",
      apiKey: "secret-key",
      profile: options.profile ?? gemma,
      timeouts: { ...settings.timeouts, ...options.timeouts },
      retry: { attempts: options.attempts ?? 3, baseDelayMs: 100, maxDelayMs: 150 },
    },
    {
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );
  return { provider: p, delays };
}

const hello = [{ role: "user", content: "안녕" }] as const;

describe("OpenAICompatibleProvider", () => {
  it("스트리밍 조각을 모아 답·추론·사용량을 돌려주고 이벤트를 낸다", async () => {
    server = await startFakeServer(
      sse(
        delta({ role: "assistant", content: "", reasoning: "생각" }),
        delta({ content: "안녕" }),
        delta({ content: "하세요" }, "stop"),
        { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } },
      ),
    );
    const events: ModelEvent[] = [];
    const response = await provider(server.url).provider.chat({ messages: hello }, { onEvent: (e) => events.push(e) });
    expect(response).toEqual({
      content: "안녕하세요",
      reasoning: "생각",
      toolCalls: [],
      finishReason: "stop",
      usage: { promptTokens: 10, completionTokens: 3 },
    });
    expect(events).toEqual([
      { type: "reasoning", delta: "생각" },
      { type: "content", delta: "안녕" },
      { type: "content", delta: "하세요" },
    ]);
  });

  it("요청 본문: 모델·스트리밍·프로필 파라미터·추론 강도 파라미터·인증 머리", async () => {
    server = await startFakeServer(sse(delta({ content: "ok" }, "stop")));
    await provider(server.url).provider.chat({ messages: hello, reasoning: "high", jsonOutput: true });
    const request = server.requests[0];
    expect(request?.body).toMatchObject({
      model: "test-model",
      stream: true,
      temperature: 0.2,
      reasoning_effort: "high",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "안녕" }],
    });
    expect(request?.body).not.toHaveProperty("tools");
    expect(request?.headers["authorization"]).toBe("Bearer secret-key");
  });

  it("추론 강도를 주지 않으면 프로필 기본값(off → none)을 보낸다", async () => {
    server = await startFakeServer(sse(delta({ content: "ok" }, "stop")));
    await provider(server.url).provider.chat({ messages: hello });
    expect(server.requests[0]?.body["reasoning_effort"]).toBe("none");
  });

  it("프로필에 없는 추론 강도는 요청을 보내지 않고 실패한다", async () => {
    server = await startFakeServer(sse(delta({ content: "ok" }, "stop")));
    const narrow: ModelProfile = { ...gemma, reasoning: { default: "off", levels: { off: {} } } };
    await expect(provider(server.url, { profile: narrow }).provider.chat({ messages: hello, reasoning: "high" })).rejects.toMatchObject({
      code: "unsupported_reasoning",
    });
    expect(server.requests).toHaveLength(0);
  });

  it("여러 조각으로 나뉜 도구 호출을 index 별로 모은다", async () => {
    server = await startFakeServer(
      sse(
        delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "add", arguments: '{"a":' } }] }),
        delta({ tool_calls: [{ index: 1, id: "c2", function: { name: "read", arguments: '{"path":"x"}' } }] }),
        delta({ tool_calls: [{ index: 0, function: { arguments: "2}" } }] }, "tool_calls"),
      ),
    );
    const response = await provider(server.url).provider.chat({ messages: hello });
    expect(response.toolCalls).toEqual([
      { id: "c1", name: "add", arguments: '{"a":2}' },
      { id: "c2", name: "read", arguments: '{"path":"x"}' },
    ]);
    expect(response.finishReason).toBe("tool_calls");
  });

  it("도구 호출이 든 대화를 OpenAI 형식으로 보내고, 추론 내용은 넣지 않는다", async () => {
    server = await startFakeServer(sse(delta({ content: "ok" }, "stop")));
    await provider(server.url).provider.chat({
      messages: [
        { role: "user", content: "더해" },
        { role: "assistant", content: "", reasoning: "속생각", toolCalls: [{ id: "c1", name: "add", arguments: '{"a":1}' }] },
        { role: "tool", toolCallId: "c1", name: "add", content: "3" },
      ],
      tools: [{ name: "add", description: "더하기", parameters: { type: "object" } }],
    });
    expect(server.requests[0]?.body["messages"]).toEqual([
      { role: "user", content: "더해" },
      { role: "assistant", content: "", tool_calls: [{ id: "c1", type: "function", function: { name: "add", arguments: '{"a":1}' } }] },
      { role: "tool", tool_call_id: "c1", content: "3" },
    ]);
    expect(server.requests[0]?.body["tools"]).toEqual([
      { type: "function", function: { name: "add", description: "더하기", parameters: { type: "object" } } },
    ]);
  });

  it("503 이면 지수 간격으로 다시 보내고 성공하면 돌려준다", async () => {
    server = await startFakeServer(status(503), status(503), sse(delta({ content: "ok" }, "stop")));
    const events: ModelEvent[] = [];
    const { provider: p, delays } = provider(server.url);
    const response = await p.chat({ messages: hello }, { onEvent: (e) => events.push(e) });
    expect(response.content).toBe("ok");
    expect(delays).toEqual([100, 150]);
    expect(events.filter((e) => e.type === "retry").map((e) => (e as { attempt: number }).attempt)).toEqual([1, 2]);
  });

  it("재시도를 다 쓰면 마지막 오류로 실패한다", async () => {
    server = await startFakeServer(status(503, "busy"));
    const error = await provider(server.url).provider.chat({ messages: hello }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelError);
    expect(error).toMatchObject({ code: "http", status: 503 });
    expect(server.requests).toHaveLength(3);
  });

  it("400 은 다시 보내지 않는다", async () => {
    server = await startFakeServer(status(400, "bad"));
    await expect(provider(server.url).provider.chat({ messages: hello })).rejects.toMatchObject({ code: "http", status: 400, retryable: false });
    expect(server.requests).toHaveLength(1);
  });

  it("서버가 꺼져 있으면 연결 실패를 재시도한 뒤 network 오류", async () => {
    server = await startFakeServer(status(200));
    const url = server.url;
    await server.close();
    server = undefined;
    const events: ModelEvent[] = [];
    const error = await provider(url).provider.chat({ messages: hello }, { onEvent: (e) => events.push(e) }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "network" });
    expect(events.filter((e) => e.type === "retry")).toHaveLength(2);
  });

  it("스트림이 끝 표시 없이 끊기면 다시 보낸다", async () => {
    server = await startFakeServer(
      (res) => {
        sseHead(res);
        sseData(res, delta({ content: "반" }));
        res.socket?.destroy();
      },
      sse(delta({ content: "완성" }, "stop")),
    );
    const response = await provider(server.url).provider.chat({ messages: hello });
    expect(response.content).toBe("완성");
    expect(server.requests).toHaveLength(2);
  });

  it("조각 사이가 idleMs 를 넘으면 timeout", async () => {
    server = await startFakeServer((res) => {
      sseHead(res);
      sseData(res, delta({ content: "느림" }));
    });
    await expect(
      provider(server.url, { attempts: 1, timeouts: { idleMs: 50 } }).provider.chat({ messages: hello }),
    ).rejects.toMatchObject({ code: "timeout" });
  });

  it("취소하면 aborted 로 끝나고 다시 보내지 않는다", async () => {
    server = await startFakeServer((res) => {
      sseHead(res);
      sseData(res, delta({ content: "..." }));
    });
    const controller = new AbortController();
    const pending = provider(server.url).provider.chat(
      { messages: hello },
      { signal: controller.signal, onEvent: () => controller.abort() },
    );
    await expect(pending).rejects.toMatchObject({ code: "aborted" });
    expect(server.requests).toHaveLength(1);
  });

  it("스트림 안의 error 조각은 서버 오류로 실패한다", async () => {
    server = await startFakeServer(sse({ error: { message: "model not found" } }));
    await expect(provider(server.url).provider.chat({ messages: hello })).rejects.toMatchObject({ code: "http" });
  });
});

/** 게이트웨이 테스트와 같은 예시 응답(2단계 계획 5장 — 한쪽만 바꾸면 다른 쪽이 깨진다) */
const QUEUED_STREAM = readFileSync(new URL("../../../gateway/test/fixtures/queued-stream.sse", import.meta.url), "utf8");

describe("게이트웨이 규약(M15)", () => {
  it("순번 주석을 해석한다(다른 주석은 무시)", () => {
    expect(parseQueueComment(": queue position=3 ahead=2")).toEqual({ position: 3, ahead: 2 });
    expect(parseQueueComment(": queue position=0 ahead=0")).toEqual({ position: 0, ahead: 0 });
    expect(parseQueueComment(": ping")).toBeUndefined();
    expect(parseQueueComment("data: {}")).toBeUndefined();
  });

  it("Retry-After: 초·HTTP 날짜·잘못된 값", () => {
    expect(parseRetryAfter("2")).toBe(2000);
    expect(parseRetryAfter(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfter("soon")).toBeUndefined();
    expect(parseRetryAfter(null)).toBeUndefined();
  });

  it("공유 예시 응답: queue 이벤트(순번 → 처리 시작) 뒤 답", async () => {
    server = await startFakeServer((res) => {
      sseHead(res);
      res.end(QUEUED_STREAM);
    });
    const events: ModelEvent[] = [];
    const response = await provider(server.url).provider.chat({ messages: hello }, { onEvent: (e) => events.push(e) });
    expect(response.content).toBe("안녕하세요");
    expect(events.slice(0, 2)).toEqual([
      { type: "queue", position: 1, ahead: 0 },
      { type: "queue", position: 0, ahead: 0 },
    ]);
  });

  it("대기 중에는 순번 알림이 무응답 타이머를 다시 잰다(idleMs 보다 오래 기다려도 된다)", async () => {
    server = await startFakeServer((res) => {
      sseHead(res);
      let n = 0;
      const timer = setInterval(() => {
        n++;
        if (n < 8) {
          res.write(`: queue position=1 ahead=0\n\n`);
          return;
        }
        clearInterval(timer);
        res.write(": queue position=0 ahead=0\n\n");
        sseData(res, delta({ content: "끝" }, "stop"));
        res.end("data: [DONE]\n\n");
      }, 20);
    });
    const response = await provider(server.url, { attempts: 1, timeouts: { idleMs: 60, totalMs: 100 } }).provider.chat({ messages: hello });
    expect(response.content).toBe("끝");
  });

  it("대기 전체가 queueMs 를 넘으면 timeout(대기열)", async () => {
    let timer: NodeJS.Timeout | undefined;
    server = await startFakeServer((res) => {
      sseHead(res);
      timer = setInterval(() => res.write(": queue position=2 ahead=1\n\n"), 15);
      res.on("close", () => clearInterval(timer));
    });
    await expect(
      provider(server.url, { attempts: 1, timeouts: { idleMs: 1000, queueMs: 120 } }).provider.chat({ messages: hello }),
    ).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("대기열") as unknown });
    clearInterval(timer);
  });

  it("처리가 시작된 뒤 첫 조각이 firstTokenMs 안에 오지 않으면 timeout(첫 응답)", async () => {
    server = await startFakeServer((res) => {
      sseHead(res);
      res.write(": queue position=0 ahead=0\n\n");
    });
    await expect(
      provider(server.url, { attempts: 1, timeouts: { idleMs: 10_000, firstTokenMs: 80 } }).provider.chat({ messages: hello }),
    ).rejects.toMatchObject({ code: "timeout", message: expect.stringContaining("첫 응답") as unknown });
  });

  it("첫 조각 전에는 idleMs 가 아니라 firstTokenMs 를 본다(긴 prefill)", async () => {
    server = await startFakeServer((res) => {
      sseHead(res);
      setTimeout(() => {
        sseData(res, delta({ content: "늦은 첫 조각" }, "stop"));
        res.end("data: [DONE]\n\n");
      }, 120);
    });
    const response = await provider(server.url, { attempts: 1, timeouts: { idleMs: 40, firstTokenMs: 2000 } }).provider.chat({ messages: hello });
    expect(response.content).toBe("늦은 첫 조각");
  });

  it("503 의 Retry-After 를 재시도 간격으로 따른다", async () => {
    server = await startFakeServer(
      (res) => {
        res.writeHead(503, { "content-type": "application/json", "retry-after": "7" });
        res.end(JSON.stringify({ error: { message: "대기열이 가득 찼습니다", code: "queue_full" } }));
      },
      sse(delta({ content: "됨" }, "stop")),
    );
    const events: ModelEvent[] = [];
    const p = provider(server.url);
    const response = await p.provider.chat({ messages: hello }, { onEvent: (e) => events.push(e) });
    expect(response.content).toBe("됨");
    expect(p.delays).toEqual([7000]);
    expect(events[0]).toMatchObject({ type: "retry", delayMs: 7000, reason: expect.stringContaining("대기열이 가득 찼습니다") as unknown });
  });

  it("401 은 다시 보내지 않는다", async () => {
    server = await startFakeServer(status(401, JSON.stringify({ error: { message: "인증 토큰이 없거나 맞지 않습니다" } })));
    await expect(provider(server.url).provider.chat({ messages: hello })).rejects.toMatchObject({ code: "http", status: 401 });
    expect(server.requests).toHaveLength(1);
  });

  it("대기 뒤 SSE 오류 조각의 상태 코드로 재시도를 판단한다", async () => {
    server = await startFakeServer(
      sse({ error: { message: "모델 서버에 연결하지 못했습니다", code: "upstream_unavailable", status: 502 } }),
      sse(delta({ content: "복구" }, "stop")),
    );
    const response = await provider(server.url).provider.chat({ messages: hello });
    expect(response.content).toBe("복구");
    expect(server.requests).toHaveLength(2);
  });

  it("secrets 는 인증 키를 내놓는다(작업 로그 마스킹용)", () => {
    expect(provider("http://127.0.0.1:1/v1").provider.secrets).toEqual(["secret-key"]);
  });
});
