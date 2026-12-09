/**
 * MCP 서버 관리(4단계 M26). 세션 동안 서버를 띄워 두고, 서버의 도구를 에이전트 도구로 바꾼다.
 *
 * - 서버는 세션 시작이 아니라 처음 도구 목록이 필요할 때(작업 시작) 띄운다. 세션이 닫히면 모두 끝낸다.
 * - 도구 이름은 "<서버 id>__<도구 이름>". 모델 도구 이름 규칙에 맞지 않으면 싣지 않고 알린다.
 * - 등급은 사용자 설정 mcp.servers[].grades 에 적은 값, 없으면 exec(승인). 서버의 annotations 는 믿지 않는다(PRD 7.3).
 * - 서버가 연속 3번 실패하면(시작 실패·호출 중 종료) 그 세션에서는 끈다. 도구 호출이 성공하면 셈을 다시 시작한다.
 * - 결과는 text 만 싣고 셸 출력과 같은 상한으로 자른다. isError 는 도구 실패다.
 */
import path from "node:path";
import { z } from "zod";
import { MCP_NAME_SEPARATOR, type McpServer, type Settings } from "../config/schema.js";
import { OutputBuffer } from "../shell/runner.js";
import type { AgentTool, ToolContext, ToolResult } from "../tools/types.js";
import { fail } from "../tools/types.js";
import { VERSION } from "../version.js";
import { McpClient, McpError, resultText, type McpToolInfo, type McpTransport } from "./client.js";
import { ProcessTransport, serverWorkDir } from "./process.js";

/** 연속 실패가 이만큼이면 이 세션에서 그 서버를 끈다 */
export const MCP_MAX_FAILURES = 3;
const TOOL_NAME = /^[a-zA-Z0-9_-]{1,64}$/;
const DESCRIPTION_CHARS = 2000;

export type McpConnect = (server: McpServer, settings: Settings, secrets: ReadonlyMap<string, string>) => Promise<McpTransport & { readonly stderr?: string }>;

export interface McpHubOptions {
  projectRoot: string;
  /** 사용자 데이터 폴더(서버 작업 폴더·Job 도우미) */
  dataDir: string;
  /** secretEnv 의 비밀값 읽기 */
  readSecret?: (name: string) => string | undefined;
  /** 시험용: 프로세스 대신 다른 전송 */
  connect?: McpConnect;
}

interface ServerState {
  /** 설정이 바뀌었는지 알아보는 값 */
  key: string;
  server: McpServer;
  client?: McpClient | undefined;
  transport?: (McpTransport & { readonly stderr?: string }) | undefined;
  tools: McpToolInfo[];
  failures: number;
  lastError?: string;
}

export interface McpToolsResult {
  tools: AgentTool[];
  /** 서버에 넘긴 비밀값(작업 로그에서 가린다) */
  secrets: string[];
  /** 화면에 알릴 것(시작 실패·싣지 않은 도구) */
  notices: string[];
}

export interface McpServerStatus {
  id: string;
  ok: boolean;
  error?: string;
  tools: { name: string; fullName: string; grade: string; readOnlyHint?: boolean; description?: string }[];
}

export function mcpToolName(serverId: string, toolName: string): string {
  return `${serverId}${MCP_NAME_SEPARATOR}${toolName}`;
}

/** 서버가 준 inputSchema → 모델에 싣는 JSON Schema(최상위는 object) */
export function toolParameters(info: McpToolInfo): Record<string, unknown> {
  const schema: Record<string, unknown> = { ...info.inputSchema };
  delete schema["$schema"];
  if (schema["type"] === undefined) schema["type"] = "object";
  if (schema["type"] === "object" && schema["properties"] === undefined) schema["properties"] = {};
  return schema;
}

/** 받은 인자의 기본 검사: 객체이고 required 가 다 있다. 나머지 검증은 서버가 한다 */
export function toolInput(info: McpToolInfo): z.ZodType<Record<string, unknown>> {
  const required = Array.isArray(info.inputSchema["required"]) ? (info.inputSchema["required"] as unknown[]).filter((r): r is string => typeof r === "string") : [];
  return z.looseObject({}).superRefine((value, ctx) => {
    for (const key of required) {
      if (!(key in value)) ctx.addIssue({ code: "custom", path: [key], message: "필요한 인자가 없습니다" });
    }
  }) as z.ZodType<Record<string, unknown>>;
}

export class McpHub {
  private readonly states = new Map<string, ServerState>();
  private closing = false;

  constructor(private readonly options: McpHubOptions) {}

  private connect: McpConnect = (server, settings, secrets) =>
    this.options.connect !== undefined
      ? this.options.connect(server, settings, secrets)
      : ProcessTransport.spawn({
          server,
          settings,
          projectRoot: this.options.projectRoot,
          cwd: serverWorkDir(this.options.dataDir, server.id),
          secrets,
          binDir: path.join(this.options.dataDir, "bin"),
        });

  private readSecrets(server: McpServer, notices: string[]): Map<string, string> {
    const values = new Map<string, string>();
    for (const [env, name] of Object.entries(server.secretEnv)) {
      let value: string | undefined;
      try {
        value = this.options.readSecret?.(name);
      } catch {
        value = undefined;
      }
      if (value === undefined || value === "") notices.push(`MCP 서버 ${server.id}: 비밀값 ${name}(${env}) 이 보관되어 있지 않아 넘기지 않았습니다`);
      else values.set(name, value);
    }
    return values;
  }

  private async start(state: ServerState, settings: Settings, notices: string[]): Promise<void> {
    if (state.client !== undefined && !state.client.closed) return;
    if (state.failures >= MCP_MAX_FAILURES) {
      throw new McpError(`연속 ${MCP_MAX_FAILURES}번 실패해 이 세션에서는 껐습니다(마지막 오류: ${state.lastError ?? "?"})`, "closed");
    }
    const timeoutMs = state.server.startTimeoutMs ?? settings.shell.defaultTimeoutMs;
    let transport: (McpTransport & { readonly stderr?: string }) | undefined;
    try {
      transport = await this.connect(state.server, settings, this.readSecrets(state.server, notices));
      const client = new McpClient(transport);
      const started = transport;
      transport.onClose((reason) => {
        if (state.transport !== started) return;
        state.client = undefined;
        state.transport = undefined;
        if (!this.closing) {
          state.failures++;
          state.lastError = `서버가 끝났습니다(${reason})`;
        }
      });
      state.transport = transport;
      await client.initialize(VERSION, timeoutMs);
      state.tools = await client.listTools(timeoutMs);
      for (const s of client.skipped) notices.push(`MCP 서버 ${state.server.id}: 도구 ${s}`);
      state.client = client;
    } catch (error) {
      const tail = transport?.stderr ?? "";
      const message = `${(error as Error).message}${tail === "" ? "" : `\n서버 stderr 끝부분:\n${tail.slice(-800)}`}`;
      if (state.transport === transport) {
        state.transport = undefined;
        state.client = undefined;
      }
      await transport?.close().catch(() => undefined);
      state.failures++;
      state.lastError = (error as Error).message;
      throw new McpError(message, error instanceof McpError ? error.code : "closed");
    }
  }

  /** 설정에 맞춰 서버를 띄우고(이미 떠 있으면 그대로) 이 작업에 실을 도구를 만든다 */
  async tools(settings: Settings): Promise<McpToolsResult> {
    const notices: string[] = [];
    const disabled = new Set(settings.mcp.disabled);
    const wanted = settings.mcp.servers.filter((s) => !disabled.has(s.id));
    // 설정에서 빠졌거나 바뀐 서버는 끝낸다
    for (const [id, state] of this.states) {
      const now = wanted.find((s) => s.id === id);
      if (now === undefined || JSON.stringify(now) !== state.key) {
        await state.transport?.close().catch(() => undefined);
        this.states.delete(id);
      }
    }
    const secrets = new Set<string>();
    const lists = await Promise.all(
      wanted.map(async (server) => {
        let state = this.states.get(server.id);
        if (state === undefined) {
          state = { key: JSON.stringify(server), server, tools: [], failures: 0 };
          this.states.set(server.id, state);
        }
        for (const v of this.readSecrets(server, [])) secrets.add(v[1]);
        try {
          await this.start(state, settings, notices);
        } catch (error) {
          notices.push(`MCP 서버 ${server.id} 의 도구를 싣지 않았습니다: ${(error as Error).message}`);
          return [];
        }
        return this.agentTools(state, notices);
      }),
    );
    return { tools: lists.flat(), secrets: [...secrets], notices };
  }

  private agentTools(state: ServerState, notices: string[]): AgentTool[] {
    const { server } = state;
    const seen = new Set<string>();
    const tools: AgentTool[] = [];
    for (const info of state.tools) {
      const fullName = mcpToolName(server.id, info.name);
      if (!TOOL_NAME.test(fullName)) {
        notices.push(`MCP 서버 ${server.id}: 도구 이름 ${info.name} 은(는) 모델 도구 이름 규칙(영문·숫자·_·-, 64자)에 맞지 않아 싣지 않았습니다`);
        continue;
      }
      if (seen.has(fullName)) continue;
      seen.add(fullName);
      const grade = server.grades[info.name] ?? "exec";
      const hint = info.annotations?.readOnlyHint === true ? " — 서버는 읽기 전용이라고 알리지만 그 신고는 믿지 않는다" : "";
      tools.push({
        name: fullName,
        description: `(MCP ${server.id}) ${info.description ?? info.name}`.slice(0, DESCRIPTION_CHARS),
        input: toolInput(info),
        parameters: toolParameters(info),
        classify: () => ({ grade, reason: `MCP 도구(${server.id})${server.grades[info.name] === undefined ? " — 등급을 정하지 않아 exec" : ""}${hint}` }),
        run: (input, ctx) => this.call(server.id, info.name, input, ctx),
      } satisfies AgentTool<Record<string, unknown>> as AgentTool);
    }
    return tools;
  }

  /** 도구 호출. 서버가 끝나 있으면(연속 실패 상한 안에서) 다시 띄운다 */
  async call(serverId: string, toolName: string, input: unknown, ctx: ToolContext): Promise<ToolResult> {
    const state = this.states.get(serverId);
    if (state === undefined) return fail(`MCP 서버 ${serverId} 가 이 세션에 없습니다`);
    const settings = ctx.settings;
    try {
      await this.start(state, settings, []);
    } catch (error) {
      return fail(`MCP 서버 ${serverId} 를 쓸 수 없습니다: ${(error as Error).message}`);
    }
    const client = state.client;
    if (client === undefined) return fail(`MCP 서버 ${serverId} 를 쓸 수 없습니다`);
    const timeoutMs = Math.min(state.server.callTimeoutMs ?? settings.shell.defaultTimeoutMs, settings.shell.maxTimeoutMs);
    let result;
    try {
      result = await client.callTool(toolName, input ?? {}, { timeoutMs, ...(ctx.signal === undefined ? {} : { signal: ctx.signal }) });
    } catch (error) {
      return fail(error instanceof McpError ? error.message : `MCP 호출 오류: ${String(error)}`);
    }
    state.failures = 0;
    const buffer = new OutputBuffer(settings.shell.maxOutputBytes);
    buffer.push(Buffer.from(resultText(result), "utf8"));
    const text = buffer.text().trimEnd();
    return { ok: result.isError !== true, output: text === "" ? "(내용 없음)" : text };
  }

  /** 서버별 상태(CLI mcp list·test) */
  async status(settings: Settings): Promise<McpServerStatus[]> {
    const { notices } = await this.tools(settings);
    return settings.mcp.servers
      .filter((s) => !settings.mcp.disabled.includes(s.id))
      .map((server) => {
        const state = this.states.get(server.id);
        const ok = state?.client !== undefined;
        const error = notices.find((n) => n.startsWith(`MCP 서버 ${server.id} 의 도구를 싣지 않았습니다`));
        return {
          id: server.id,
          ok,
          ...(error === undefined ? {} : { error }),
          tools: (state?.tools ?? []).filter((t) => TOOL_NAME.test(mcpToolName(server.id, t.name))).map((t) => ({
            name: t.name,
            fullName: mcpToolName(server.id, t.name),
            grade: server.grades[t.name] ?? "exec",
            ...(t.annotations?.readOnlyHint === undefined ? {} : { readOnlyHint: t.annotations.readOnlyHint }),
            ...(t.description === undefined ? {} : { description: t.description }),
          })),
        };
      });
  }

  /** 모든 서버를 끝낸다 */
  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.states.values()].map((s) => s.transport?.close().catch(() => undefined)));
    this.states.clear();
  }
}

/** MCP 서버가 쓰는 비밀값 이름(확장이 secret/get 으로 미리 넘긴다) */
export function mcpSecretNames(settings: Settings): string[] {
  return [...new Set(settings.mcp.servers.flatMap((s) => Object.values(s.secretEnv)))];
}
