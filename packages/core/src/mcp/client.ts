/**
 * MCP 클라이언트(4단계 M26, PRD 7.3). stdio 위 줄 단위 JSON-RPC 2.0 으로 도구만 쓴다:
 * initialize → notifications/initialized → tools/list → tools/call.
 *
 * - 서버 → 클라이언트 요청은 ping 만 답하고 나머지(sampling·roots·elicitation)는 "없는 메서드"로 거절한다.
 *   샘플링은 바깥 서버가 우리 모델과 문맥을 쓰는 길이라 열지 않는다.
 * - 받은 메시지는 zod 로 검사한다. 모양이 틀린 응답은 그 요청의 실패다(프로세스는 계속).
 * - 전송(McpTransport)은 프로세스(process.ts)든 시험용 메모리 연결이든 같다.
 */
import { z } from "zod";

/** 요청하는 규약 버전과, 도구 부분이 같아 받아들이는 버전 */
export const MCP_PROTOCOL_VERSION = "2025-06-18";
export const MCP_ACCEPTED_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

export interface McpTransport {
  /** 줄 하나(개행 없이)를 보낸다 */
  send(line: string): void;
  onLine(listener: (line: string) => void): void;
  /** 서버가 끝났다(이유) */
  onClose(listener: (reason: string) => void): void;
  /** 입력을 닫고, 끝나지 않으면 트리째 끝낸다 */
  close(): Promise<void>;
}

export class McpError extends Error {
  constructor(
    message: string,
    readonly code: "timeout" | "closed" | "protocol" | "remote" | "cancelled",
  ) {
    super(message);
  }
}

const ResponseSchema = z.looseObject({
  jsonrpc: z.literal("2.0").optional(),
  id: z.union([z.number(), z.string()]),
  result: z.unknown().optional(),
  error: z.looseObject({ code: z.number(), message: z.string() }).optional(),
});

const InitializeResultSchema = z.looseObject({
  protocolVersion: z.string(),
  capabilities: z.looseObject({ tools: z.looseObject({}).optional() }),
  serverInfo: z.looseObject({ name: z.string(), version: z.string().optional() }).optional(),
});
export type McpInitializeResult = z.infer<typeof InitializeResultSchema>;

export const McpToolInfoSchema = z.looseObject({
  name: z.string().min(1),
  description: z.string().optional(),
  inputSchema: z.looseObject({}),
  annotations: z.looseObject({ readOnlyHint: z.boolean().optional(), destructiveHint: z.boolean().optional() }).optional(),
});
export type McpToolInfo = z.infer<typeof McpToolInfoSchema>;

const ToolsListSchema = z.looseObject({
  tools: z.array(z.unknown()),
  nextCursor: z.string().optional(),
});

const CallResultSchema = z.looseObject({
  content: z.array(z.looseObject({ type: z.string() })).default([]),
  isError: z.boolean().optional(),
});
export type McpCallResult = z.infer<typeof CallResultSchema>;

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: McpError) => void;
  timer: NodeJS.Timeout;
}

export interface RequestOptions {
  timeoutMs: number;
  signal?: AbortSignal;
}

/** tools/list 쪽 수 상한(서버가 끝없이 커서를 줄 때) */
const MAX_LIST_PAGES = 20;

export class McpClient {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private closedReason: string | undefined;
  /** 모양이 틀려 버린 도구(이름·이유) */
  readonly skipped: string[] = [];

  constructor(private readonly transport: McpTransport) {
    transport.onLine((line) => this.receive(line));
    transport.onClose((reason) => this.fail(reason));
  }

  get closed(): boolean {
    return this.closedReason !== undefined;
  }

  private fail(reason: string): void {
    this.closedReason ??= reason;
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new McpError(`MCP 서버가 끝났습니다: ${reason}`, "closed"));
      this.pending.delete(id);
    }
  }

  private receive(line: string): void {
    const text = line.trim();
    if (text === "") return;
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return; // 규약 밖의 출력(서버가 stdout 에 로그를 쓴 경우)은 버린다
    }
    if (typeof message !== "object" || message === null || Array.isArray(message)) return;
    const m = message as Record<string, unknown>;
    if (typeof m["method"] === "string") {
      // 서버 → 클라이언트 요청(id 있음)이면 답한다. 알림(id 없음)은 무시한다(도구 목록은 작업 중 고정)
      if (m["id"] !== undefined) {
        const reply =
          m["method"] === "ping"
            ? { jsonrpc: "2.0", id: m["id"], result: {} }
            : { jsonrpc: "2.0", id: m["id"], error: { code: -32601, message: "이 클라이언트는 도구 호출만 지원합니다" } };
        this.transport.send(JSON.stringify(reply));
      }
      return;
    }
    const parsed = ResponseSchema.safeParse(m);
    if (!parsed.success || typeof parsed.data.id !== "number") return;
    const pending = this.pending.get(parsed.data.id);
    if (pending === undefined) return;
    this.pending.delete(parsed.data.id);
    clearTimeout(pending.timer);
    if (parsed.data.error !== undefined) pending.reject(new McpError(`${parsed.data.error.message} (오류 ${parsed.data.error.code})`, "remote"));
    else pending.resolve(parsed.data.result);
  }

  request(method: string, params: unknown, options: RequestOptions): Promise<unknown> {
    if (this.closedReason !== undefined) return Promise.reject(new McpError(`MCP 서버가 끝났습니다: ${this.closedReason}`, "closed"));
    if (options.signal?.aborted === true) return Promise.reject(new McpError("사용자가 중지했습니다", "cancelled"));
    const id = this.nextId++;
    return new Promise<unknown>((resolve, reject) => {
      const onAbort = (): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        this.notify("notifications/cancelled", { requestId: id, reason: "사용자가 중지했습니다" });
        reject(new McpError("사용자가 중지했습니다", "cancelled"));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        options.signal?.removeEventListener("abort", onAbort);
        this.notify("notifications/cancelled", { requestId: id, reason: "시간 초과" });
        reject(new McpError(`${method}: 시간 초과(${Math.round(options.timeoutMs / 1000)}초)`, "timeout"));
      }, options.timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          options.signal?.removeEventListener("abort", onAbort);
          resolve(v);
        },
        reject: (e) => {
          options.signal?.removeEventListener("abort", onAbort);
          reject(e);
        },
        timer,
      });
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.transport.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closedReason !== undefined) return;
    this.transport.send(JSON.stringify({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) }));
  }

  async initialize(clientVersion: string, timeoutMs: number): Promise<McpInitializeResult> {
    const raw = await this.request(
      "initialize",
      { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "codeagent", version: clientVersion } },
      { timeoutMs },
    );
    const parsed = InitializeResultSchema.safeParse(raw);
    if (!parsed.success) throw new McpError("initialize 응답 모양이 틀립니다", "protocol");
    if (!(MCP_ACCEPTED_VERSIONS as readonly string[]).includes(parsed.data.protocolVersion)) {
      throw new McpError(`지원하지 않는 MCP 규약 버전입니다: ${parsed.data.protocolVersion}(받는 버전 ${MCP_ACCEPTED_VERSIONS.join(", ")})`, "protocol");
    }
    if (parsed.data.capabilities.tools === undefined) throw new McpError("이 서버는 도구(tools)를 제공하지 않습니다", "protocol");
    this.notify("notifications/initialized");
    return parsed.data;
  }

  async listTools(timeoutMs: number): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_LIST_PAGES; page++) {
      const raw = await this.request("tools/list", cursor === undefined ? {} : { cursor }, { timeoutMs });
      const parsed = ToolsListSchema.safeParse(raw);
      if (!parsed.success) throw new McpError("tools/list 응답 모양이 틀립니다", "protocol");
      for (const item of parsed.data.tools) {
        const tool = McpToolInfoSchema.safeParse(item);
        if (tool.success) tools.push(tool.data);
        else this.skipped.push(`${typeof (item as { name?: unknown }).name === "string" ? (item as { name: string }).name : "(이름 없음)"}: 정의 모양이 틀립니다`);
      }
      cursor = parsed.data.nextCursor;
      if (cursor === undefined || cursor === "") break;
    }
    return tools;
  }

  async callTool(name: string, args: unknown, options: RequestOptions): Promise<McpCallResult> {
    const raw = await this.request("tools/call", { name, arguments: args }, options);
    const parsed = CallResultSchema.safeParse(raw);
    if (!parsed.success) throw new McpError("tools/call 응답 모양이 틀립니다", "protocol");
    return parsed.data;
  }
}

/** 호출 결과 → 모델에 돌려줄 글. text 만 싣고 나머지는 종류만 알린다 */
export function resultText(result: McpCallResult): string {
  const parts = result.content.map((c) => (c.type === "text" && typeof c["text"] === "string" ? c["text"] : `(지원하지 않는 내용: ${c.type})`));
  return parts.join("\n");
}
