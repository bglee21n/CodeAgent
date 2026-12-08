/**
 * 실제 게이트웨이(M14)를 띄워 코어 클라이언트를 붙인다(2단계 계획 M15 완료 기준).
 * 상류는 가짜 OpenAI 호환 서버다.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TokenStore, parseConfig, startGateway, type Gateway } from "@codeagent/gateway";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import type { ModelProfile } from "../../src/config/schema.js";
import { probeGateway } from "../../src/model/gateway.js";
import { OpenAICompatibleProvider } from "../../src/model/openai.js";
import type { ModelEvent } from "../../src/model/types.js";
import { delta, sse, startFakeServer, type FakeServer, type Handler } from "../helpers/fake-server.js";

const settings = parseSettings(DEFAULT_SETTINGS, "test");
const gemma = settings.profiles["gemma-small"] as ModelProfile;
const hello = [{ role: "user", content: "안녕" }] as const;

let dir: string;
let upstream: FakeServer | undefined;
let gateway: Gateway | undefined;
afterEach(async () => {
  await gateway?.close();
  await upstream?.close();
  gateway = undefined;
  upstream = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function setup(handlers: Handler[], config: Record<string, unknown> = {}): Promise<{ gw: Gateway; tokens: { kim: string; lee: string } }> {
  dir = mkdtempSync(path.join(tmpdir(), "codeagent-gw-"));
  upstream = await startFakeServer(...handlers);
  const loaded = parseConfig(
    { listen: { host: "127.0.0.1", port: 0 }, upstream: { baseUrl: upstream.url }, queueCommentIntervalMs: 20, ...config },
    path.join(dir, "gateway.json"),
  );
  const store = new TokenStore(loaded.tokensFile);
  const tokens = { kim: store.add("kim"), lee: store.add("lee") };
  gateway = await startGateway(loaded);
  return { gw: gateway, tokens };
}

function client(gw: Gateway, token: string, delays: number[] = []): OpenAICompatibleProvider {
  return new OpenAICompatibleProvider(
    {
      baseUrl: `${gw.url}/v1`,
      model: "gemma",
      apiKey: token,
      profile: gemma,
      timeouts: { ...settings.timeouts, idleMs: 2000 },
      retry: { attempts: 3, baseDelayMs: 10, maxDelayMs: 20 },
    },
    {
      sleep: async (ms) => {
        delays.push(ms);
      },
    },
  );
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("시간 초과");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const reply = sse(delta({ role: "assistant", content: "안녕" }), delta({ content: "하세요" }, "stop"), {
  choices: [],
  usage: { prompt_tokens: 5, completion_tokens: 2 },
});

/** 첫 요청은 풀어 줄 때까지 붙잡는다 */
function holdFirst(hold: Promise<void>): Handler {
  return (res, request, index) => {
    if (index === 0) void hold.then(() => reply(res, request, index));
    else reply(res, request, index);
  };
}

function filesUnder(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const full = path.join(root, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

describe("코어 ↔ 게이트웨이", () => {
  it("인증 성공: 답과 사용량을 받는다, 게이트웨이로 알아본다", async () => {
    const { gw, tokens } = await setup([reply]);
    const response = await client(gw, tokens.kim).chat({ messages: hello });
    expect(response.content).toBe("안녕하세요");
    expect(response.usage).toEqual({ promptTokens: 5, completionTokens: 2 });
    const probe = await probeGateway({ baseUrl: `${gw.url}/v1`, apiKey: tokens.kim });
    expect(probe).toMatchObject({ kind: "gateway", status: { user: "kim", concurrency: 4 } });
  });

  it("인증 실패: 401 로 끝나고 다시 보내지 않는다, 상류에 닿지 않는다", async () => {
    const { gw } = await setup([reply]);
    const delays: number[] = [];
    await expect(client(gw, "cag_wrong", delays).chat({ messages: hello })).rejects.toMatchObject({ code: "http", status: 401 });
    expect(delays).toEqual([]);
    expect(upstream?.requests).toHaveLength(0);
    expect(await probeGateway({ baseUrl: `${gw.url}/v1`, apiKey: "cag_wrong" })).toMatchObject({ kind: "unauthorized", httpStatus: 401 });
  });

  it("기다리면 queue 이벤트(순번 → 처리 시작) 뒤 답을 받는다", async () => {
    const hold = deferred();
    const { gw, tokens } = await setup([holdFirst(hold.promise)], { concurrency: 1 });
    const first = client(gw, tokens.kim).chat({ messages: hello });
    await until(() => upstream?.requests.length === 1);
    const events: ModelEvent[] = [];
    const second = client(gw, tokens.lee).chat({ messages: hello }, { onEvent: (e) => events.push(e) });
    await until(() => events.some((e) => e.type === "queue"));
    hold.resolve();
    expect((await second).content).toBe("안녕하세요");
    await first;
    const queue = events.filter((e) => e.type === "queue");
    expect(queue[0]).toEqual({ type: "queue", position: 1, ahead: 0 });
    expect(queue.at(-1)).toEqual({ type: "queue", position: 0, ahead: 0 });
    // 처리 시작 알림 뒤에 내용이 온다
    expect(events.findIndex((e) => e.type === "content")).toBeGreaterThan(events.findLastIndex((e) => e.type === "queue"));
  });

  it("대기 중 중지: aborted 로 끝나고, 그 요청은 상류로 가지 않는다", async () => {
    const hold = deferred();
    const { gw, tokens } = await setup([holdFirst(hold.promise)], { concurrency: 1 });
    const first = client(gw, tokens.kim).chat({ messages: hello });
    await until(() => upstream?.requests.length === 1);
    const controller = new AbortController();
    const second = client(gw, tokens.lee).chat(
      { messages: hello },
      { signal: controller.signal, onEvent: (e) => e.type === "queue" && controller.abort() },
    );
    await expect(second).rejects.toMatchObject({ code: "aborted" });
    await until(() => gw.queue.snapshot().waiting === 0);
    hold.resolve();
    await first;
    expect(upstream?.requests).toHaveLength(1);
  });

  it("상류의 429 Retry-After 를 게이트웨이가 넘기고 코어가 그 간격으로 재시도한다", async () => {
    const { gw, tokens } = await setup([
      (res) => {
        res.writeHead(429, { "content-type": "application/json", "retry-after": "3" });
        res.end(JSON.stringify({ error: { message: "too many" } }));
      },
      reply,
    ]);
    const delays: number[] = [];
    const response = await client(gw, tokens.kim, delays).chat({ messages: hello });
    expect(response.content).toBe("안녕하세요");
    expect(delays).toEqual([3000]);
  });

  it("대기열이 가득 차면 503 Retry-After 로 재시도한다", async () => {
    const hold = deferred();
    const { gw, tokens } = await setup([holdFirst(hold.promise)], { concurrency: 1, maxQueue: 0, retryAfterSeconds: 4 });
    const first = client(gw, tokens.kim).chat({ messages: hello });
    await until(() => upstream?.requests.length === 1);
    const delays: number[] = [];
    const p = new OpenAICompatibleProvider(client(gw, tokens.lee).config, {
      sleep: async (ms) => {
        delays.push(ms);
        hold.resolve();
        await first;
      },
    });
    expect((await p.chat({ messages: hello })).content).toBe("안녕하세요");
    expect(delays).toEqual([4000]);
  });

  it("토큰이 게이트웨이의 어떤 파일에도 원문으로 없다", async () => {
    const { gw, tokens } = await setup([reply]);
    await client(gw, tokens.kim).chat({ messages: hello });
    await expect(client(gw, `${tokens.kim}x`).chat({ messages: hello })).rejects.toMatchObject({ status: 401 });
    await until(() => filesUnder(dir).some((f) => f.includes("usage")));
    const files = filesUnder(dir);
    expect(files.length).toBeGreaterThan(1);
    for (const file of files) expect(readFileSync(file, "utf8")).not.toContain(tokens.kim);
  });
});
