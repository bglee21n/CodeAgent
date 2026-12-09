/**
 * OpenAI 호환 Chat Completions 클라이언트(PRD 5장 모델 게이트웨이, 1단계 구현 계획 M1).
 * 개발 PC 의 Ollama 와 모델 서버의 vLLM 을 같은 코드로 부른다. 서버별 차이는 모델 프로필이 흡수한다.
 *
 * 스트리밍으로 받으며, 연결 실패·시간 초과·스트림 끊김·재시도 가능한 HTTP 상태는 설정의 retry 만큼 다시 보낸다.
 * 재시도하면 처음부터 다시 받으므로, 받는 쪽은 retry 이벤트에서 그때까지 받은 조각을 버려야 한다.
 *
 * 모델 게이트웨이(2단계 M14·M15): 기다려야 하면 게이트웨이가 머리를 먼저 보내고 SSE 주석
 * ": queue position=N ahead=M" 을 보낸다(차례가 오면 position=0). 이것을 queue 이벤트로 내고, 시간 제한을 나눈다.
 *   - 대기 중: 순번 알림 사이가 idleMs, 대기 전체가 queueMs. totalMs 는 대기가 끝난 뒤부터 잰다.
 *   - 처리 시작(머리 또는 position=0) → 첫 data 조각: firstTokenMs(긴 문맥의 prefill)
 *   - 그 뒤 조각 사이: idleMs
 * 503·429 의 Retry-After 는 재시도 간격으로 따른다(queueMs 를 넘지 않게).
 */
import { bodyBytes, guardExternal } from "./external.js";
import { SettingsError, type ResolvedModel } from "../config/load.js";
import type { ModelProfile, Settings } from "../config/schema.js";
import { agentDirs } from "../paths.js";
import { SecretStore, secretsDir, type SecretReader } from "../secrets/store.js";
import { ModelError } from "./errors.js";
import type { ChatMessage, ChatOptions, ChatRequest, ChatResponse, ModelProvider, ToolCall, ToolDefinition } from "./types.js";

export interface ProviderConfig {
  baseUrl: string;
  model: string;
  apiKey?: string | undefined;
  profile: ModelProfile;
  timeouts: Settings["timeouts"];
  retry: Settings["retry"];
  /** 외부(상용) 공급자 — 보내기 전 비밀값 필터 관문(model/external.ts)을 지난다(5단계 M33) */
  external?: boolean;
}

export interface ProviderDeps {
  fetch?: typeof fetch;
  /** 모델 연결의 secret 을 꺼낸다(기본: 사용자 데이터 폴더의 DPAPI 보관소) */
  readSecret?: SecretReader;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export function createProvider(
  resolved: ResolvedModel,
  settings: Settings,
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: ProviderDeps = {},
): OpenAICompatibleProvider {
  const { connection, profile } = resolved;
  let apiKey: string | undefined;
  if (connection.apiKeyEnv !== undefined && connection.secret !== undefined) {
    throw new SettingsError("모델 연결", [`${connection.id}: apiKeyEnv 와 secret 중 하나만 씁니다`]);
  }
  if (connection.secret !== undefined) {
    const read = deps.readSecret ?? new SecretStore(secretsDir(agentDirs())).reader();
    try {
      apiKey = read(connection.secret);
    } catch (error) {
      throw new SettingsError("모델 연결", [`${connection.id}: ${error instanceof Error ? error.message : String(error)}`]);
    }
    if (apiKey === undefined || apiKey === "") {
      throw new SettingsError("모델 연결", [
        `${connection.id}: 저장된 토큰 ${connection.secret} 이(가) 없습니다. codeagent login --model ${connection.id} 로 넣으세요`,
      ]);
    }
  }
  if (connection.apiKeyEnv !== undefined) {
    apiKey = env[connection.apiKeyEnv];
    if (apiKey === undefined || apiKey === "") {
      throw new SettingsError("모델 연결", [`${connection.id}: 환경변수 ${connection.apiKeyEnv} 에 인증 키가 없습니다`]);
    }
  }
  return new OpenAICompatibleProvider(
    { baseUrl: connection.baseUrl, model: connection.model, apiKey, profile, timeouts: settings.timeouts, retry: settings.retry, external: connection.external },
    deps,
  );
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new ModelError("aborted", "취소됨"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ModelError("aborted", "취소됨"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

interface WireToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type WireMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string; tool_calls?: WireToolCall[]; reasoning?: string }
  | { role: "tool"; tool_call_id: string; content: string };

export function toWireMessages(messages: readonly ChatMessage[], keepReasoning: boolean): WireMessage[] {
  return messages.map((m): WireMessage => {
    switch (m.role) {
      case "system":
      case "user":
        return { role: m.role, content: m.content };
      case "tool":
        return { role: "tool", tool_call_id: m.toolCallId, content: m.content };
      case "assistant": {
        const wire: WireMessage = { role: "assistant", content: m.content };
        if (m.toolCalls !== undefined && m.toolCalls.length > 0) {
          wire.tool_calls = m.toolCalls.map((c) => ({
            id: c.id,
            type: "function",
            function: { name: c.name, arguments: c.arguments },
          }));
        }
        if (keepReasoning && m.reasoning !== undefined && m.reasoning !== "") wire.reasoning = m.reasoning;
        return wire;
      }
    }
  });
}

function toWireTools(tools: readonly ToolDefinition[]): unknown[] {
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

interface StreamHandlers {
  /** 바이트가 왔다(지금 단계의 무응답 타이머를 다시 잰다) */
  line: () => void;
  queue: (position: number, ahead: number) => void;
  data: () => void;
}

const QUEUE_COMMENT = /^:\s*queue\s+position=(\d+)\s+ahead=(\d+)\s*$/;

/** 게이트웨이 대기 순번 주석(": queue position=N ahead=M"). 다른 주석이면 undefined */
export function parseQueueComment(line: string): { position: number; ahead: number } | undefined {
  const m = QUEUE_COMMENT.exec(line);
  if (m === null) return undefined;
  return { position: Number(m[1]), ahead: Number(m[2]) };
}

/** Retry-After: 초 또는 HTTP 날짜 → ms. 해석할 수 없으면 undefined */
export function parseRetryAfter(value: string | null, now: number = Date.now()): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** 오류 응답 본문: OpenAI 형식 JSON 이면 메시지만, 아니면 앞부분 */
function httpErrorText(status: number, text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } };
    if (typeof parsed.error?.message === "string") return parsed.error.message;
  } catch {
    // 아래로
  }
  return text.slice(0, 300) || String(status);
}

interface Accumulator {
  content: string;
  reasoning: string;
  calls: Map<number, { id: string; name: string; arguments: string }>;
  finishReason: string | null;
  usage: ChatResponse["usage"];
}

export class OpenAICompatibleProvider implements ModelProvider {
  private readonly fetchImpl: typeof fetch;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly url: string;

  constructor(
    readonly config: ProviderConfig,
    deps: ProviderDeps = {},
  ) {
    this.fetchImpl = deps.fetch ?? fetch;
    this.sleep = deps.sleep ?? abortableSleep;
    this.url = `${config.baseUrl.replace(/\/+$/, "")}/chat/completions`;
  }

  get secrets(): readonly string[] {
    return this.config.apiKey === undefined ? [] : [this.config.apiKey];
  }

  async chat(request: ChatRequest, options: ChatOptions = {}): Promise<ChatResponse> {
    let body: Record<string, unknown>;
    if (this.config.external === true) {
      // 외부 공급자: 비밀값을 가린 본문만 보낸다(필터가 실패하면 redaction_failed 로 보내지 않는다)
      const guarded = guardExternal(request, [...(options.secrets ?? []), ...this.secrets]);
      body = this.buildBody(guarded.request);
      options.onEvent?.({ type: "external_send", bytes: bodyBytes(body), redacted: guarded.counts, total: guarded.total });
    } else {
      body = this.buildBody(request);
    }
    const { attempts, baseDelayMs, maxDelayMs } = this.config.retry;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.send(body, options);
      } catch (error) {
        const e = error instanceof ModelError ? error : new ModelError("network", String(error), undefined, { cause: error });
        if (!e.retryable || attempt >= attempts || options.signal?.aborted === true) throw e;
        const backoff = Math.min(baseDelayMs * 2 ** (attempt - 1), maxDelayMs);
        const delayMs = e.retryAfterMs === undefined ? backoff : Math.min(e.retryAfterMs, this.config.timeouts.queueMs);
        options.onEvent?.({ type: "retry", attempt, delayMs, reason: e.message });
        await this.sleep(delayMs, options.signal);
      }
    }
  }

  buildBody(request: ChatRequest): Record<string, unknown> {
    const { profile } = this.config;
    const level = request.reasoning ?? profile.reasoning.default;
    const levelParams = profile.reasoning.levels[level];
    if (levelParams === undefined) {
      throw new ModelError("unsupported_reasoning", `이 모델 프로필은 추론 강도 '${level}' 을(를) 지원하지 않습니다`);
    }
    const body: Record<string, unknown> = {
      ...profile.params,
      ...levelParams,
      model: this.config.model,
      stream: true,
      stream_options: { include_usage: true },
      messages: toWireMessages(request.messages, profile.keepReasoning),
    };
    if (request.tools !== undefined && request.tools.length > 0) body["tools"] = toWireTools(request.tools);
    if (request.jsonOutput === true) body["response_format"] = { type: "json_object" };
    return body;
  }

  private async send(body: Record<string, unknown>, options: ChatOptions): Promise<ChatResponse> {
    const { connectMs, idleMs, totalMs, queueMs, firstTokenMs } = this.config.timeouts;
    const controller = new AbortController();
    let timedOut: string | undefined;
    const expire = (what: string) => (): void => {
      timedOut = what;
      controller.abort();
    };
    const onAbort = (): void => controller.abort();
    if (options.signal?.aborted === true) throw new ModelError("aborted", "취소됨");
    options.signal?.addEventListener("abort", onAbort, { once: true });

    let total = setTimeout(expire(`전체 시간(${totalMs}ms)`), totalMs);
    const connect = setTimeout(expire(`연결(${connectMs}ms)`), connectMs);
    let queue: ReturnType<typeof setTimeout> | undefined;
    /** 지금 단계의 무응답 타이머(대기 알림 간격 / 첫 응답 / 조각 간격) */
    let wait: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number, what: string): void => {
      clearTimeout(wait);
      wait = setTimeout(expire(`${what}(${ms}ms)`), ms);
    };
    let phase: "first" | "queued" | "streaming" = "first";
    const rearm = (): void => {
      if (phase === "queued") arm(idleMs, "대기 순번 알림 간격");
      else if (phase === "first") arm(firstTokenMs, "첫 응답");
      else arm(idleMs, "응답 간격");
    };
    const stream: StreamHandlers = {
      line: rearm,
      queue: (position, ahead) => {
        // 대기 중에는 전체 시간을 재지 않는다 — 대기가 끝난 시점부터 다시 잰다
        clearTimeout(total);
        total = setTimeout(expire(`전체 시간(${totalMs}ms)`), totalMs);
        if (position > 0) {
          if (queue === undefined) queue = setTimeout(expire(`대기열(${queueMs}ms)`), queueMs);
          phase = "queued";
        } else {
          clearTimeout(queue);
          phase = "first";
        }
        rearm();
        options.onEvent?.({ type: "queue", position, ahead });
      },
      data: () => {
        if (phase !== "streaming") {
          clearTimeout(queue);
          phase = "streaming";
        }
        rearm();
      },
    };
    const classify = (error: unknown, fallback: "network" | "stream_interrupted"): ModelError => {
      if (options.signal?.aborted === true) return new ModelError("aborted", "취소됨");
      if (timedOut !== undefined) return new ModelError("timeout", `${timedOut} 초과`);
      if (error instanceof ModelError) return error;
      const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : "";
      const message = fallback === "network" ? `모델 서버에 연결할 수 없습니다 (${this.url})${cause}` : `응답 스트림이 끊겼습니다${cause}`;
      return new ModelError(fallback, message, undefined, { cause: error });
    };

    try {
      const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
      if (this.config.apiKey !== undefined) headers["authorization"] = `Bearer ${this.config.apiKey}`;
      let response: Response;
      try {
        response = await this.fetchImpl(this.url, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
          signal: controller.signal,
        });
      } catch (error) {
        throw classify(error, "network");
      }
      clearTimeout(connect);
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        const retryAfterMs = parseRetryAfter(response.headers.get("retry-after"));
        throw new ModelError(
          "http",
          `모델 서버 오류 HTTP ${response.status}: ${httpErrorText(response.status, text)}`,
          response.status,
          retryAfterMs === undefined ? undefined : { retryAfterMs },
        );
      }
      if (response.body === null) throw new ModelError("bad_response", "응답 본문이 없습니다");
      rearm();
      try {
        return await this.readStream(response.body, options, stream);
      } catch (error) {
        throw classify(error, "stream_interrupted");
      }
    } finally {
      clearTimeout(total);
      clearTimeout(connect);
      clearTimeout(queue);
      clearTimeout(wait);
      options.signal?.removeEventListener("abort", onAbort);
    }
  }

  private async readStream(body: ReadableStream<Uint8Array>, options: ChatOptions, handlers: StreamHandlers): Promise<ChatResponse> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const acc: Accumulator = { content: "", reasoning: "", calls: new Map(), finishReason: null, usage: undefined };
    let buffer = "";
    let done = false;
    while (!done) {
      const { value, done: ended } = await reader.read();
      if (ended) break;
      handlers.line();
      buffer += decoder.decode(value, { stream: true });
      let newline: number;
      while (!done && (newline = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        if (line.startsWith(":")) {
          const queued = parseQueueComment(line);
          if (queued !== undefined) handlers.queue(queued.position, queued.ahead);
          continue;
        }
        if (!line.startsWith("data:")) continue;
        handlers.data();
        const data = line.slice(5).trim();
        if (data === "[DONE]") done = true;
        else if (data !== "") this.applyChunk(data, acc, options);
      }
    }
    if (done) await reader.cancel().catch(() => undefined);
    if (!done && acc.finishReason === null) {
      throw new ModelError("stream_interrupted", "응답 스트림이 끝 표시 없이 끊겼습니다");
    }
    const toolCalls: ToolCall[] = [...acc.calls.entries()]
      .sort(([a], [b]) => a - b)
      .map(([index, c]) => ({ id: c.id !== "" ? c.id : `call_${index}`, name: c.name, arguments: c.arguments }));
    return {
      content: acc.content,
      reasoning: acc.reasoning,
      toolCalls,
      finishReason: acc.finishReason,
      usage: acc.usage,
    };
  }

  private applyChunk(data: string, acc: Accumulator, options: ChatOptions): void {
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(data) as Record<string, unknown>;
    } catch {
      throw new ModelError("bad_response", `해석할 수 없는 응답 조각: ${data.slice(0, 200)}`);
    }
    // 게이트웨이가 머리를 보낸 뒤(대기 중) 실패하면 상태 코드를 담은 오류 조각을 보낸다
    const error = chunk["error"] as { message?: unknown; status?: unknown } | undefined;
    if (error !== undefined) {
      const status = typeof error.status === "number" ? error.status : undefined;
      const message = typeof error.message === "string" ? error.message : JSON.stringify(error);
      throw new ModelError("http", `모델 서버 오류${status === undefined ? "" : ` HTTP ${status}`}: ${message}`, status);
    }
    const usage = chunk["usage"] as { prompt_tokens?: number; completion_tokens?: number } | null | undefined;
    if (usage !== null && usage !== undefined) {
      acc.usage = { promptTokens: usage.prompt_tokens ?? 0, completionTokens: usage.completion_tokens ?? 0 };
    }
    const choices = chunk["choices"] as Array<Record<string, unknown>> | undefined;
    const choice = choices?.[0];
    if (choice === undefined) return;
    const delta = (choice["delta"] ?? {}) as Record<string, unknown>;

    const content = delta["content"];
    if (typeof content === "string" && content !== "") {
      acc.content += content;
      options.onEvent?.({ type: "content", delta: content });
    }
    // Ollama·최신 vLLM 은 reasoning, 이전 vLLM 은 reasoning_content
    const reasoning = delta["reasoning"] ?? delta["reasoning_content"];
    if (typeof reasoning === "string" && reasoning !== "") {
      acc.reasoning += reasoning;
      options.onEvent?.({ type: "reasoning", delta: reasoning });
    }
    const toolCalls = delta["tool_calls"] as Array<Record<string, unknown>> | undefined;
    for (const call of toolCalls ?? []) {
      const index = typeof call["index"] === "number" ? call["index"] : acc.calls.size;
      const entry = acc.calls.get(index) ?? { id: "", name: "", arguments: "" };
      if (typeof call["id"] === "string" && call["id"] !== "") entry.id = call["id"];
      const fn = (call["function"] ?? {}) as Record<string, unknown>;
      if (typeof fn["name"] === "string" && fn["name"] !== "") entry.name = fn["name"];
      const args = fn["arguments"];
      if (typeof args === "string") entry.arguments += args;
      else if (args !== undefined && args !== null) entry.arguments += JSON.stringify(args);
      acc.calls.set(index, entry);
    }
    if (typeof choice["finish_reason"] === "string") acc.finishReason = choice["finish_reason"];
  }
}
