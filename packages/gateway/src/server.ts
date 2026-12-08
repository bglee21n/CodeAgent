/**
 * 모델 게이트웨이 서버(2단계 M14). Node 내장 http/https 만 쓴다.
 *
 * POST /v1/chat/completions  스트리밍·비스트리밍 프록시(큐를 거친다)
 * GET  /v1/models            상류 그대로(허용 목록이 있으면 거른다)
 * GET  /v1/queue             내 순번·전체 대기·처리 중 수
 * GET  /healthz              프로세스만(재시작 판단용)
 * GET  /readyz               상류 확인 포함
 *
 * 스트리밍 요청이 기다려야 하면 상류로 보내기 전까지 SSE 주석(": queue position=N ahead=M")을 보내고,
 * 차례가 오면 ": queue position=0 ahead=0" 을 한 번 보낸다.
 * OpenAI 호환 클라이언트는 주석을 무시하므로 다른 도구도 그대로 붙는다.
 */
import { readFileSync } from "node:fs";
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { bearerToken, TokenStore } from "./auth.js";
import type { LoadedConfig } from "./config.js";
import { GatewayLogs } from "./logs.js";
import { QueueCancelledError, QueueFullError, RequestQueue, type Ticket } from "./queue.js";

export interface GatewayDeps {
  fetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /** 로그 시각(테스트용) */
  clock?: () => Date;
}

export interface Gateway {
  server: Server;
  /** http(s)://주소:포트 */
  url: string;
  queue: RequestQueue;
  tokens: TokenStore;
  logs: GatewayLogs;
  close(): Promise<void>;
}

/** 대기 순번 주석. 코어(M15)가 같은 모양을 해석한다 */
export function queueComment(position: number, ahead: number): string {
  return `: queue position=${position} ahead=${ahead}\n\n`;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly headers: Record<string, string> = {},
  ) {
    super(message);
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": Buffer.byteLength(text), ...headers });
  res.end(text);
}

function sendError(res: ServerResponse, error: HttpError): void {
  sendJson(res, error.status, { error: { message: error.message, type: "gateway_error", code: error.code } }, error.headers);
}

async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const declared = Number(req.headers["content-length"] ?? "0");
  if (declared > limit) throw new HttpError(413, "body_too_large", `요청 본문이 상한(${limit}바이트)을 넘습니다`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buf = chunk as Buffer;
    size += buf.length;
    if (size > limit) throw new HttpError(413, "body_too_large", `요청 본문이 상한(${limit}바이트)을 넘습니다`);
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function normalizeIp(ip: string | undefined): string {
  if (ip === undefined) return "";
  return ip.startsWith("::ffff:") ? ip.slice(7) : ip;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** SSE 이벤트 하나의 data(JSON)에서 사용량 */
function usageOf(value: unknown): { promptTokens: number; completionTokens: number } | undefined {
  if (!isRecord(value) || !isRecord(value["usage"])) return undefined;
  const u = value["usage"];
  const p = u["prompt_tokens"];
  const c = u["completion_tokens"];
  return typeof p === "number" && typeof c === "number" ? { promptTokens: p, completionTokens: c } : undefined;
}

export async function startGateway(loaded: LoadedConfig, deps: GatewayDeps = {}): Promise<Gateway> {
  const { config } = loaded;
  const doFetch = deps.fetch ?? fetch;
  const env = deps.env ?? process.env;
  const now = deps.now ?? Date.now;
  const tokens = new TokenStore(loaded.tokensFile);
  const logs = new GatewayLogs(loaded.logDir, config.logRetentionDays, deps.clock);
  logs.prune();
  const queue = new RequestQueue({
    concurrency: config.concurrency,
    maxQueue: config.maxQueue,
    retryAfterSeconds: config.retryAfterSeconds,
    now,
  });
  const upstream = config.upstream.baseUrl.replace(/\/+$/, "");
  const apiKey = config.upstream.apiKeyEnv === undefined ? undefined : env[config.upstream.apiKeyEnv];
  const upstreamHeaders = (): Record<string, string> => ({
    "content-type": "application/json",
    ...(apiKey === undefined || apiKey === "" ? {} : { authorization: `Bearer ${apiKey}` }),
  });

  const clientIp = (req: IncomingMessage): string => {
    const remote = normalizeIp(req.socket.remoteAddress);
    const forwarded = req.headers["x-forwarded-for"];
    if (config.trustedProxies.includes(remote) && typeof forwarded === "string" && forwarded.trim() !== "") {
      return forwarded.split(",")[0]?.trim() ?? remote;
    }
    return remote;
  };

  /**
   * 상류 호출. 응답 머리까지 connectTimeoutMs. signal 은 본문을 읽는 동안에도 상류 요청을 끊는다
   * (클라이언트가 끊으면 vLLM 이 생성을 멈추게).
   */
  const callUpstream = async (pathName: string, init: RequestInit, signal: AbortSignal): Promise<Response> => {
    const ac = new AbortController();
    if (signal.aborted) ac.abort();
    else signal.addEventListener("abort", () => ac.abort(), { once: true });
    const timer = setTimeout(() => ac.abort(), config.upstream.connectTimeoutMs);
    try {
      return await doFetch(`${upstream}${pathName}`, { ...init, signal: ac.signal });
    } finally {
      clearTimeout(timer);
    }
  };

  const handleModels = async (res: ServerResponse, signal: AbortSignal): Promise<void> => {
    let response: Response;
    try {
      response = await callUpstream("/models", { headers: upstreamHeaders() }, signal);
    } catch {
      throw new HttpError(502, "upstream_unavailable", "모델 서버에 연결하지 못했습니다");
    }
    const text = await response.text();
    if (!response.ok || config.limits.models.length === 0) {
      res.writeHead(response.status, { "content-type": response.headers.get("content-type") ?? "application/json" });
      res.end(text);
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      throw new HttpError(502, "upstream_invalid", "모델 서버의 모델 목록이 JSON 이 아닙니다");
    }
    const data = isRecord(body) && Array.isArray(body["data"]) ? body["data"] : [];
    const allowed = data.filter((m) => isRecord(m) && typeof m["id"] === "string" && config.limits.models.includes(m["id"]));
    sendJson(res, 200, { ...(isRecord(body) ? body : {}), object: "list", data: allowed });
  };

  const handleChat = async (req: IncomingMessage, res: ServerResponse, user: string): Promise<void> => {
    const raw = await readBody(req, config.limits.maxBodyBytes);
    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new HttpError(400, "invalid_json", "요청 본문이 JSON 이 아닙니다");
    }
    if (!isRecord(body)) throw new HttpError(400, "invalid_request", "요청 본문은 JSON 객체여야 합니다");
    const model = body["model"];
    if (typeof model !== "string" || model === "") throw new HttpError(400, "invalid_request", "model 이 없습니다");
    if (config.limits.models.length > 0 && !config.limits.models.includes(model)) {
      throw new HttpError(400, "model_not_allowed", `이 게이트웨이에서 쓸 수 없는 모델입니다: ${model}`);
    }
    const cap = config.limits.maxTokens;
    if (cap !== undefined) {
      for (const key of ["max_tokens", "max_completion_tokens"]) {
        const v = body[key];
        if (typeof v === "number" && v > cap) body[key] = cap;
      }
    }
    const stream = body["stream"] === true;
    const clientWantsUsage = isRecord(body["stream_options"]) && body["stream_options"]["include_usage"] === true;
    if (stream) body["stream_options"] = { ...(isRecord(body["stream_options"]) ? body["stream_options"] : {}), include_usage: true };

    let ticket: Ticket;
    try {
      ticket = queue.enqueue(user);
    } catch (error) {
      if (error instanceof QueueFullError) {
        logs.usage({ user, model, stream, status: "queue_full", httpStatus: 503, queueMs: 0, processMs: 0 });
        throw new HttpError(503, "queue_full", error.message, { "retry-after": String(error.retryAfterSeconds) });
      }
      throw error;
    }

    const upstreamAbort = new AbortController();
    let clientGone = false;
    res.on("close", () => {
      if (res.writableEnded) return;
      clientGone = true;
      ticket.release();
      upstreamAbort.abort();
    });

    const record = (status: string, extra: { httpStatus?: number; promptTokens?: number; completionTokens?: number }, startedAt?: number): void => {
      const t = now();
      logs.usage({
        user,
        model,
        stream,
        status,
        ...extra,
        queueMs: (startedAt ?? t) - ticket.enqueuedAt,
        processMs: startedAt === undefined ? 0 : t - startedAt,
      });
    };

    // 기다려야 하면(스트리밍만) 머리를 먼저 보내고 순번 주석을 보낸다
    let ticker: NodeJS.Timeout | undefined;
    const sseHeaders = { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache", connection: "keep-alive" };
    if (stream && ticket.position().position > 0) {
      res.writeHead(200, sseHeaders);
      const tell = (): void => {
        const p = ticket.position();
        if (p.position > 0) res.write(queueComment(p.position, p.ahead));
      };
      tell();
      ticker = setInterval(tell, config.queueCommentIntervalMs);
    }
    try {
      await ticket.ready;
    } catch (error) {
      if (ticker !== undefined) clearInterval(ticker);
      if (error instanceof QueueCancelledError) {
        record(clientGone ? "client_closed" : "queue_cancelled", {});
        return;
      }
      throw error;
    }
    if (ticker !== undefined) {
      clearInterval(ticker);
      // 기다렸던 스트림에 대기가 끝났음을 알린다 — 클라이언트는 여기서부터 첫 응답 시간을 잰다
      if (!clientGone) res.write(queueComment(0, 0));
    }
    const startedAt = now();

    /** 이미 SSE 머리를 보냈으면 오류도 SSE 로 보낸다 */
    const failStream = (status: number, code: string, message: string): void => {
      res.write(`data: ${JSON.stringify({ error: { message, type: "gateway_error", code, status } })}\n\n`);
      res.end();
    };

    try {
      let response: Response;
      try {
        response = await callUpstream("/chat/completions", { method: "POST", headers: upstreamHeaders(), body: JSON.stringify(body) }, upstreamAbort.signal);
      } catch {
        if (clientGone) {
          record("client_closed", {}, startedAt);
          return;
        }
        record("upstream_unavailable", { httpStatus: 502 }, startedAt);
        if (res.headersSent) failStream(502, "upstream_unavailable", "모델 서버에 연결하지 못했습니다");
        else sendError(res, new HttpError(502, "upstream_unavailable", "모델 서버에 연결하지 못했습니다"));
        return;
      }

      if (!response.ok) {
        const text = await response.text().catch(() => "");
        record("upstream_error", { httpStatus: response.status }, startedAt);
        if (res.headersSent) {
          failStream(response.status, "upstream_error", text.slice(0, 500) || `모델 서버 오류 ${response.status}`);
          return;
        }
        const retryAfter = response.headers.get("retry-after");
        res.writeHead(response.status, {
          "content-type": response.headers.get("content-type") ?? "application/json",
          ...(retryAfter === null ? {} : { "retry-after": retryAfter }),
        });
        res.end(text);
        return;
      }

      if (!stream) {
        const text = await response.text();
        let usage: { promptTokens: number; completionTokens: number } | undefined;
        try {
          usage = usageOf(JSON.parse(text));
        } catch {
          usage = undefined;
        }
        res.writeHead(200, { "content-type": response.headers.get("content-type") ?? "application/json" });
        res.end(text);
        record("ok", { httpStatus: 200, ...(usage ?? {}) }, startedAt);
        return;
      }

      if (!res.headersSent) res.writeHead(200, sseHeaders);
      let usage: { promptTokens: number; completionTokens: number } | undefined;
      let buffer = "";
      const decoder = new TextDecoder();
      const flushEvent = (event: string): void => {
        const data = event
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trimStart())
          .join("\n");
        if (data !== "" && data !== "[DONE]") {
          try {
            const value = JSON.parse(data) as unknown;
            const u = usageOf(value);
            if (u !== undefined) usage = u;
            // 클라이언트가 청하지 않은 사용량 전용 조각(choices 가 빈 것)은 넘기지 않는다
            if (u !== undefined && !clientWantsUsage && isRecord(value) && Array.isArray(value["choices"]) && value["choices"].length === 0) return;
          } catch {
            // JSON 이 아닌 조각은 그대로 넘긴다
          }
        }
        res.write(`${event}\n\n`);
      };
      const reader = response.body?.getReader();
      if (reader !== undefined) {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          for (;;) {
            const m = /\r?\n\r?\n/.exec(buffer);
            if (m === null) break;
            flushEvent(buffer.slice(0, m.index));
            buffer = buffer.slice(m.index + m[0].length);
          }
        }
        buffer += decoder.decode();
        if (buffer.trim() !== "") flushEvent(buffer.trimEnd());
      }
      res.end();
      record("ok", { httpStatus: 200, ...(usage ?? {}) }, startedAt);
    } catch (error) {
      if (clientGone) {
        record("client_closed", {}, startedAt);
        return;
      }
      record("error", {}, startedAt);
      if (res.headersSent) failStream(502, "proxy_error", (error as Error).message);
      else throw error;
    } finally {
      ticket.release();
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse, who: { user?: string }): Promise<void> => {
    const pathName = new URL(req.url ?? "/", "http://gateway").pathname;
    const method = req.method ?? "GET";
    const abort = new AbortController();
    res.on("close", () => abort.abort());

    if (pathName === "/healthz") {
      if (method !== "GET") throw new HttpError(405, "method_not_allowed", "GET 만 받습니다");
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (pathName === "/readyz") {
      if (method !== "GET") throw new HttpError(405, "method_not_allowed", "GET 만 받습니다");
      try {
        const r = await callUpstream("/models", { headers: upstreamHeaders() }, AbortSignal.timeout(5000));
        await r.body?.cancel();
        sendJson(res, r.ok ? 200 : 503, { status: r.ok ? "ready" : "upstream_error", upstreamStatus: r.status, ...queue.snapshot() });
      } catch {
        sendJson(res, 503, { status: "upstream_unavailable", ...queue.snapshot() });
      }
      return;
    }
    if (!pathName.startsWith("/v1/")) throw new HttpError(404, "not_found", "없는 경로입니다");

    const token = bearerToken(req.headers.authorization);
    const user = token === undefined ? undefined : tokens.verify(token);
    if (user === undefined) {
      throw new HttpError(401, "invalid_token", "인증 토큰이 없거나 맞지 않습니다", { "www-authenticate": "Bearer" });
    }
    who.user = user;

    const allow = (expected: string): void => {
      if (method !== expected) throw new HttpError(405, "method_not_allowed", `${expected} 만 받습니다`);
    };
    switch (pathName) {
      case "/v1/chat/completions":
        allow("POST");
        await handleChat(req, res, user);
        return;
      case "/v1/models":
        allow("GET");
        await handleModels(res, abort.signal);
        return;
      case "/v1/queue":
        allow("GET");
        sendJson(res, 200, { user, ...queue.snapshot(), mine: queue.userPositions(user) });
        return;
      default:
        throw new HttpError(404, "not_found", "없는 경로입니다");
    }
  };

  const listener = (req: IncomingMessage, res: ServerResponse): void => {
    const started = now();
    const ip = clientIp(req);
    const who: { user?: string } = {};
    res.on("close", () => {
      logs.access({
        ip,
        ...(who.user === undefined ? {} : { user: who.user }),
        method: req.method ?? "",
        path: new URL(req.url ?? "/", "http://gateway").pathname,
        status: res.statusCode,
        ms: now() - started,
      });
    });
    handle(req, res, who).then(
      () => undefined,
      (error: unknown) => {
        if (error instanceof HttpError) sendError(res, error);
        else sendError(res, new HttpError(500, "internal_error", "게이트웨이 내부 오류"));
      },
    );
  };

  const server =
    loaded.tls === undefined
      ? createHttpServer(listener)
      : createHttpsServer({ cert: readFileSync(loaded.tls.certFile), key: readFileSync(loaded.tls.keyFile) }, listener);
  // 스트리밍 응답이 길 수 있다(요청 시간 제한 없음)
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.listen.port, config.listen.host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const host = config.listen.host === "0.0.0.0" ? "127.0.0.1" : config.listen.host;
  const pruneTimer = setInterval(() => logs.prune(), 86_400_000);
  pruneTimer.unref();

  return {
    server,
    url: `${loaded.tls === undefined ? "http" : "https"}://${host.includes(":") ? `[${host}]` : host}:${port}`,
    queue,
    tokens,
    logs,
    close: () =>
      new Promise<void>((resolve) => {
        clearInterval(pruneTimer);
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
