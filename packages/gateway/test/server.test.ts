import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TokenStore } from "../src/auth.js";
import { parseConfig } from "../src/config.js";
import { startGateway, type Gateway } from "../src/server.js";

/** 게이트웨이 테스트와 코어 테스트(M15)가 함께 쓰는 예시 — 기다린 뒤 받은 스트림 */
export const QUEUED_STREAM = readFileSync(new URL("./fixtures/queued-stream.sse", import.meta.url), "utf8");

interface UpstreamRequest {
  path: string;
  body: Record<string, unknown>;
  headers: IncomingMessage["headers"];
  closed: boolean;
}

type ChatHandler = (res: ServerResponse, request: UpstreamRequest, index: number) => void | Promise<void>;

interface Upstream {
  url: string;
  requests: UpstreamRequest[];
  close: () => Promise<void>;
}

async function startUpstream(chat: ChatHandler, models: unknown = { object: "list", data: [{ id: "gemma" }, { id: "qwen" }] }): Promise<Upstream> {
  const requests: UpstreamRequest[] = [];
  const server = createServer((req, res) => {
    let text = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => (text += c));
    req.on("end", () => {
      const url = req.url ?? "";
      if (url.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(models));
        return;
      }
      const request: UpstreamRequest = { path: url, body: JSON.parse(text) as Record<string, unknown>, headers: req.headers, closed: false };
      res.on("close", () => {
        if (!res.writableEnded) request.closed = true;
      });
      const index = requests.length;
      requests.push(request);
      void chat(res, request, index);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

const chunk = (value: unknown): string => `data: ${JSON.stringify(value)}\n\n`;
const STREAM_CHUNKS = [
  { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "안녕" }, finish_reason: null }] },
  { id: "c1", object: "chat.completion.chunk", choices: [{ index: 0, delta: { content: "하세요" }, finish_reason: "stop" }] },
];
const USAGE_CHUNK = { id: "c1", object: "chat.completion.chunk", choices: [], usage: { prompt_tokens: 11, completion_tokens: 2, total_tokens: 13 } };

/** 조각을 보내고 사용량 조각(include_usage 일 때)과 [DONE] */
function streamReply(res: ServerResponse, request: UpstreamRequest): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of STREAM_CHUNKS) res.write(chunk(c));
  const opts = request.body["stream_options"] as { include_usage?: boolean } | undefined;
  if (opts?.include_usage === true) res.write(chunk(USAGE_CHUNK));
  res.end("data: [DONE]\n\n");
}

function jsonReply(res: ServerResponse): void {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "x", choices: [{ index: 0, message: { role: "assistant", content: "비밀 응답 내용" } }], usage: { prompt_tokens: 7, completion_tokens: 3 } }));
}

let dir: string;
let upstream: Upstream | undefined;
let gateway: Gateway | undefined;
afterEach(async () => {
  await gateway?.close();
  await upstream?.close();
  gateway = undefined;
  upstream = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function setup(
  chat: ChatHandler,
  config: Record<string, unknown> = {},
): Promise<{ gw: Gateway; up: Upstream; tokens: Record<string, string> }> {
  dir = mkdtempSync(path.join(tmpdir(), "gw-"));
  upstream = await startUpstream(chat);
  const loaded = parseConfig(
    { listen: { host: "127.0.0.1", port: 0 }, upstream: { baseUrl: upstream.url }, queueCommentIntervalMs: 60_000, ...config },
    path.join(dir, "gateway.json"),
  );
  const store = new TokenStore(loaded.tokensFile);
  const tokens = { kim: store.add("kim"), lee: store.add("lee"), park: store.add("park") };
  gateway = await startGateway(loaded);
  return { gw: gateway, up: upstream, tokens };
}

const post = (gw: Gateway, token: string | undefined, body: unknown, signal?: AbortSignal): Promise<Response> =>
  fetch(`${gw.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: JSON.stringify(body),
    ...(signal === undefined ? {} : { signal }),
  });

const until = async (check: () => boolean, ms = 3000): Promise<void> => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("시간 초과");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const readLog = (gw: Gateway, kind: "usage" | "access"): Record<string, unknown>[] => {
  const file = gw.logs.file(kind);
  try {
    return readFileSync(file, "utf8")
      .trim()
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  } catch {
    return [];
  }
};

describe("인증·경로", () => {
  it("토큰이 없거나 틀리면 401, healthz 는 토큰 없이, 모르는 경로는 404", async () => {
    const { gw, up, tokens } = await setup(jsonReply);
    const none = await post(gw, undefined, { model: "gemma", messages: [] });
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toBe("Bearer");
    expect(((await none.json()) as { error: { code: string } }).error.code).toBe("invalid_token");
    expect((await post(gw, "cag_nope", { model: "gemma", messages: [] })).status).toBe(401);
    expect(up.requests).toHaveLength(0);

    expect((await fetch(`${gw.url}/healthz`)).status).toBe(200);
    expect((await fetch(`${gw.url}/nope`)).status).toBe(404);
    const auth = { authorization: `Bearer ${tokens.kim}` };
    expect((await fetch(`${gw.url}/v1/nope`, { headers: auth })).status).toBe(404);
    expect((await fetch(`${gw.url}/v1/chat/completions`, { headers: auth })).status).toBe(405);
    const ready = await fetch(`${gw.url}/readyz`);
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: "ready", running: 0, waiting: 0 });
  });

  it("폐기한 토큰은 재시작 없이 막힌다", async () => {
    const { gw, tokens } = await setup(jsonReply);
    expect((await post(gw, tokens.lee, { model: "gemma", messages: [] })).status).toBe(200);
    new TokenStore(path.join(dir, "tokens.json")).revoke("lee");
    expect((await post(gw, tokens.lee, { model: "gemma", messages: [] })).status).toBe(401);
  });

  it("상류가 없으면 readyz 503, 채팅은 502", async () => {
    const { gw, up, tokens } = await setup(jsonReply);
    await up.close();
    expect((await fetch(`${gw.url}/readyz`)).status).toBe(503);
    expect((await fetch(`${gw.url}/healthz`)).status).toBe(200);
    const res = await post(gw, tokens.kim, { model: "gemma", messages: [] });
    expect(res.status).toBe(502);
  });
});

describe("프록시·사용량", () => {
  it("비스트리밍은 그대로 넘기고, 사용량 로그에는 토큰 수만(내용·토큰 원문 없음)", async () => {
    const { gw, up, tokens } = await setup(jsonReply);
    const res = await post(gw, tokens.kim, { model: "gemma", messages: [{ role: "user", content: "비밀 소스 코드" }] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { choices: { message: { content: string } }[] }).choices[0]?.message.content).toBe("비밀 응답 내용");
    expect(up.requests[0]?.body["messages"]).toEqual([{ role: "user", content: "비밀 소스 코드" }]);
    // 사용자 토큰을 상류로 넘기지 않는다
    expect(up.requests[0]?.headers.authorization).toBeUndefined();
    await until(() => readLog(gw, "usage").length === 1 && readLog(gw, "access").length === 1);
    expect(readLog(gw, "usage")[0]).toMatchObject({ user: "kim", model: "gemma", stream: false, status: "ok", promptTokens: 7, completionTokens: 3 });
    expect(readLog(gw, "access")[0]).toMatchObject({ user: "kim", method: "POST", path: "/v1/chat/completions", status: 200 });
    for (const name of readdirSync(gw.logs.dir)) {
      const text = readFileSync(path.join(gw.logs.dir, name), "utf8");
      expect(text).not.toContain("비밀");
      for (const t of Object.values(tokens)) expect(text).not.toContain(t);
    }
  });

  it("스트리밍: 사용량을 받으려 include_usage 를 넣고, 청하지 않은 클라이언트에게는 사용량 조각을 넘기지 않는다", async () => {
    const { gw, up, tokens } = await setup(streamReply);
    const res = await post(gw, tokens.kim, { model: "gemma", stream: true, messages: [] });
    const text = await res.text();
    expect(text).toBe(`${STREAM_CHUNKS.map(chunk).join("")}data: [DONE]\n\n`);
    expect(up.requests[0]?.body["stream_options"]).toEqual({ include_usage: true });
    await until(() => readLog(gw, "usage").length === 1);
    expect(readLog(gw, "usage")[0]).toMatchObject({ stream: true, status: "ok", promptTokens: 11, completionTokens: 2 });

    const wants = await post(gw, tokens.kim, { model: "gemma", stream: true, stream_options: { include_usage: true }, messages: [] });
    expect(await wants.text()).toContain('"prompt_tokens":11');
  });

  it("상류 오류는 상태·본문·Retry-After 를 그대로", async () => {
    const { gw, tokens } = await setup((res) => {
      res.writeHead(503, { "content-type": "application/json", "retry-after": "3" });
      res.end('{"error":{"message":"busy"}}');
    });
    const res = await post(gw, tokens.kim, { model: "gemma", stream: true, messages: [] });
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("3");
    expect(await res.text()).toContain("busy");
    await until(() => readLog(gw, "usage").length === 1);
    expect(readLog(gw, "usage")[0]).toMatchObject({ status: "upstream_error", httpStatus: 503 });
  });

  it("요청 검사: 모델 허용 목록·max_tokens 상한·본문 크기, models 는 허용 목록으로 거른다", async () => {
    const { gw, up, tokens } = await setup(jsonReply, { limits: { models: ["gemma"], maxTokens: 1000, maxBodyBytes: 2000 } });
    const denied = await post(gw, tokens.kim, { model: "qwen", messages: [] });
    expect(denied.status).toBe(400);
    expect(((await denied.json()) as { error: { code: string } }).error.code).toBe("model_not_allowed");
    expect((await post(gw, tokens.kim, { model: "gemma", max_tokens: 99999, max_completion_tokens: 10, messages: [] })).status).toBe(200);
    expect(up.requests[0]?.body).toMatchObject({ max_tokens: 1000, max_completion_tokens: 10 });
    expect((await post(gw, tokens.kim, { model: "gemma", messages: [{ role: "user", content: "x".repeat(5000) }] })).status).toBe(413);
    expect((await post(gw, tokens.kim, "not json{")).status).toBe(400);
    const models = await fetch(`${gw.url}/v1/models`, { headers: { authorization: `Bearer ${tokens.kim}` } });
    expect(((await models.json()) as { data: { id: string }[] }).data.map((m) => m.id)).toEqual(["gemma"]);
  });

  it("신뢰한 프록시에서 온 요청만 X-Forwarded-For 를 접속 주소로", async () => {
    const { gw, tokens } = await setup(jsonReply, { trustedProxies: ["127.0.0.1"] });
    await fetch(`${gw.url}/v1/queue`, { headers: { authorization: `Bearer ${tokens.kim}`, "x-forwarded-for": "10.1.2.3, 127.0.0.1" } });
    await until(() => readLog(gw, "access").length === 1);
    expect(readLog(gw, "access")[0]).toMatchObject({ ip: "10.1.2.3", user: "kim", path: "/v1/queue" });
  });
});

describe("큐", () => {
  it("FIFO 순서로 상류에 보내고, 기다리는 스트리밍 요청은 순번 주석을 먼저 받는다(코어와 같은 예시)", async () => {
    const hold = deferred();
    const { gw, up, tokens } = await setup(
      async (res, request, index) => {
        if (index === 0) await hold.promise;
        streamReply(res, request);
      },
      { concurrency: 1 },
    );
    const first = post(gw, tokens.kim, { model: "gemma", stream: true, messages: [{ role: "user", content: "1" }] });
    await until(() => up.requests.length === 1);
    const second = post(gw, tokens.lee, { model: "gemma", stream: true, messages: [{ role: "user", content: "2" }] });
    await until(() => gw.queue.snapshot().waiting === 1);
    const third = post(gw, tokens.park, { model: "gemma", messages: [{ role: "user", content: "3" }] });
    await until(() => gw.queue.snapshot().waiting === 2);

    const queueView = await fetch(`${gw.url}/v1/queue`, { headers: { authorization: `Bearer ${tokens.park}` } });
    expect(await queueView.json()).toEqual({ user: "park", waiting: 2, running: 1, concurrency: 1, mine: [{ position: 2, ahead: 1 }] });

    hold.resolve();
    const secondText = await (await second).text();
    expect(secondText).toBe(QUEUED_STREAM);
    await (await first).text();
    await (await third).text();
    expect(up.requests.map((r) => (r.body["messages"] as { content: string }[])[0]?.content)).toEqual(["1", "2", "3"]);
    await until(() => readLog(gw, "usage").length === 3);
    const waited = readLog(gw, "usage").find((r) => r["user"] === "lee");
    expect(waited?.["queueMs"]).toBeGreaterThan(0);
  });

  it("같은 사용자의 두 요청은 차례로(동시 처리 칸이 남아도)", async () => {
    const hold = deferred();
    const { gw, up, tokens } = await setup(
      async (res, _request, index) => {
        if (index === 0) await hold.promise;
        jsonReply(res);
      },
      { concurrency: 4 },
    );
    const say = (text: string) => ({ model: "gemma", messages: [{ role: "user", content: text }] });
    const a = post(gw, tokens.kim, say("kim-1"));
    await until(() => up.requests.length === 1);
    const b = post(gw, tokens.kim, say("kim-2"));
    await until(() => gw.queue.snapshot().waiting === 1);
    // 칸이 남아 있어 다른 사용자는 kim 의 두 번째 요청을 건너 먼저 처리된다
    expect((await post(gw, tokens.lee, say("lee"))).status).toBe(200);
    expect(gw.queue.snapshot()).toMatchObject({ waiting: 1, running: 1 });
    hold.resolve();
    await Promise.all([(await a).text(), (await b).text()]);
    expect(up.requests.map((r) => (r.body["messages"] as { content: string }[])[0]?.content)).toEqual(["kim-1", "lee", "kim-2"]);
  });

  it("대기 상한을 넘으면 503 + Retry-After", async () => {
    const hold = deferred();
    const { gw, up, tokens } = await setup(
      async (res) => {
        await hold.promise;
        jsonReply(res);
      },
      { concurrency: 1, maxQueue: 1, retryAfterSeconds: 9 },
    );
    const a = post(gw, tokens.kim, { model: "gemma", messages: [] });
    await until(() => up.requests.length === 1);
    const b = post(gw, tokens.lee, { model: "gemma", messages: [] });
    await until(() => gw.queue.snapshot().waiting === 1);
    const full = await post(gw, tokens.park, { model: "gemma", messages: [] });
    expect(full.status).toBe(503);
    expect(full.headers.get("retry-after")).toBe("9");
    hold.resolve();
    await Promise.all([a, b]);
  });

  it("기다리다 연결을 끊으면 큐에서 빠지고, 처리 중에 끊으면 상류 요청도 끊는다", async () => {
    const hold = deferred();
    const { gw, up, tokens } = await setup(
      async (res, request, index) => {
        if (index === 0) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          res.write(chunk(STREAM_CHUNKS[0]));
          await hold.promise;
          if (!res.destroyed) streamReply(res, request);
          return;
        }
        streamReply(res, request);
      },
      { concurrency: 1 },
    );
    // 처리 중인 kim, 기다리는 lee
    const kimAbort = new AbortController();
    const kim = await post(gw, tokens.kim, { model: "gemma", stream: true, messages: [] }, kimAbort.signal);
    const reader = kim.body?.getReader();
    await reader?.read();
    const leeAbort = new AbortController();
    const lee = await post(gw, tokens.lee, { model: "gemma", stream: true, messages: [] }, leeAbort.signal);
    const leeReader = lee.body?.getReader();
    const firstComment = new TextDecoder().decode((await leeReader?.read())?.value);
    expect(firstComment).toBe(": queue position=1 ahead=0\n\n");
    expect(gw.queue.snapshot().waiting).toBe(1);

    leeAbort.abort();
    await until(() => gw.queue.snapshot().waiting === 0);
    kimAbort.abort();
    await until(() => up.requests[0]?.closed === true);
    await until(() => gw.queue.snapshot().running === 0);
    hold.resolve();
    // 칸이 비었으니 다음 요청은 바로 처리된다
    const park = await post(gw, tokens.park, { model: "gemma", stream: true, messages: [] });
    expect(await park.text()).toContain("하세요");
    await until(() => readLog(gw, "usage").length === 3);
    const statuses = readLog(gw, "usage").map((r) => `${String(r["user"])}:${String(r["status"])}`);
    expect(statuses).toEqual(expect.arrayContaining(["lee:client_closed", "kim:client_closed", "park:ok"]));
  });
});

describe("TLS(PRD 6장·15.5)", () => {
  const base = { upstream: { baseUrl: "http://127.0.0.1:8000/v1" } };
  it("TLS 없이 사내망 주소로는 열지 않는다", () => {
    expect(() => parseConfig({ ...base, listen: { host: "0.0.0.0", port: 8400 } }, "gateway.json")).toThrow(/TLS 없이 0\.0\.0\.0/);
    expect(() => parseConfig({ ...base, listen: { host: "10.0.0.5", port: 8400 } }, "gateway.json")).toThrow(/tls/);
  });
  it("같은 장비·TLS·다른 장비 프록시 뒤는 받는다", () => {
    expect(() => parseConfig({ ...base, listen: { host: "127.0.0.1", port: 8400 } }, "gateway.json")).not.toThrow();
    expect(() => parseConfig({ ...base, listen: { host: "::1", port: 8400 } }, "gateway.json")).not.toThrow();
    expect(() =>
      parseConfig({ ...base, listen: { host: "0.0.0.0", port: 8400 }, tls: { certFile: "c.pem", keyFile: "k.pem" } }, "gateway.json"),
    ).not.toThrow();
    expect(() => parseConfig({ ...base, listen: { host: "0.0.0.0", port: 8400 }, trustedProxies: ["10.0.0.9"] }, "gateway.json")).not.toThrow();
  });
});

describe("의존 규칙", () => {
  it("게이트웨이는 @codeagent/core 를 import 하지 않는다", () => {
    const srcDir = new URL("../src/", import.meta.url);
    for (const name of readdirSync(srcDir)) {
      const text = readFileSync(new URL(name, srcDir), "utf8");
      expect(text, name).not.toMatch(/@codeagent\/(core|cli|eval)/);
    }
  });
});
