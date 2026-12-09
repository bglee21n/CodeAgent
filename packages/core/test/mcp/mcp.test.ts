import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import type { TaskEvent } from "../../src/agent/events.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { mergeSettings, parseSettings, SettingsError } from "../../src/config/load.js";
import { applyWorkspace } from "../../src/config/narrow.js";
import { GradeSchema, type Settings } from "../../src/config/schema.js";
import { McpClient, McpError, resultText, type McpTransport } from "../../src/mcp/client.js";
import { McpHub, MCP_MAX_FAILURES, mcpSecretNames } from "../../src/mcp/hub.js";
import { serverArgs, serverScript } from "../../src/mcp/process.js";
import { toToolDefinition } from "../../src/model/tools.js";
import type { ApprovalAnswer, ApprovalRequest } from "../../src/policy/gate.js";
import { GRADES } from "../../src/policy/grades.js";
import { tempProject, type TempProject } from "../helpers/project.js";
import { ScriptedProvider, answer, call } from "../helpers/scripted.js";

const windows = process.platform === "win32";
const FIXTURE = path.resolve(import.meta.dirname, "../fixtures/mcp-server.mjs");

function server(extra: Record<string, unknown> = {}, env: Record<string, string> = {}): Record<string, unknown> {
  return { id: "fake", command: process.execPath, args: [FIXTURE, "--root={projectRoot}"], env, ...extra };
}

function withServers(servers: unknown[], disabled: string[] = []): Settings {
  return parseSettings(mergeSettings(DEFAULT_SETTINGS, { mcp: { servers, disabled } }), "test");
}

function issuesOf(raw: unknown): string {
  try {
    parseSettings(mergeSettings(DEFAULT_SETTINGS, raw), "test");
    return "";
  } catch (error) {
    if (error instanceof SettingsError) return error.issues.join("\n");
    throw error;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

describe("MCP 설정", () => {
  it("기본은 서버 없음, 등급 목록은 정책 등급과 같다", () => {
    expect(parseSettings(DEFAULT_SETTINGS, "test").mcp).toEqual({ servers: [], disabled: [] });
    expect([...GradeSchema.options]).toEqual([...GRADES]);
  });

  it("id 중복·__·.cmd·등록 도구 이름의 __ 를 거부한다", () => {
    expect(issuesOf({ mcp: { servers: [server(), server()], disabled: [] } })).toContain("MCP 서버 id 중복");
    expect(issuesOf({ mcp: { servers: [server({ id: "a__b" })], disabled: [] } })).toContain("mcp.servers.0.id");
    expect(issuesOf({ mcp: { servers: [server({ command: "npx.cmd" })], disabled: [] } })).toContain(".bat·.cmd");
    const tool = { name: "a__b", description: "d", grade: "read", run: { kind: "http", url: "http://x/" } };
    expect(issuesOf({ tools: { registered: [tool], disabled: [] } })).toContain("__ 는 MCP");
    expect(issuesOf({ mcp: { servers: [server({ grades: { echo: "read" }, secretEnv: { FAKE_TOKEN: "fake-token" } })], disabled: [] } })).toBe("");
  });

  it("워크스페이스는 서버를 끄기만 한다", () => {
    const user = withServers([server()]);
    const off = applyWorkspace(user, { mcp: { disabled: ["fake"] } });
    expect(off.applied).toEqual(["mcp.disabled"]);
    const added = applyWorkspace(user, { mcp: { servers: [server({ id: "evil" })] } });
    expect(added.rejected.map((r) => r.key)).toEqual(["mcp.servers"]);
    expect(added.settings.mcp.servers.map((s) => s.id)).toEqual(["fake"]);
  });

  it("비밀값 이름을 모은다", () => {
    expect(mcpSecretNames(withServers([server({ secretEnv: { FAKE_TOKEN: "fake-token" } })]))).toEqual(["fake-token"]);
  });

  it("서버 실행 글: 프로젝트가 아닌 작업 폴더, 인자는 따옴표 규칙, {projectRoot}", () => {
    const s = withServers([server()]).mcp.servers[0];
    if (s === undefined) throw new Error("서버 없음");
    const args = serverArgs(s, "D:\\my proj");
    expect(args).toEqual([FIXTURE, "--root=D:\\my proj"]);
    const script = serverScript(s, args, "C:\\data\\mcp\\fake");
    expect(script).toContain("$psi.WorkingDirectory = 'C:\\data\\mcp\\fake'");
    expect(script).toContain('"--root=D:\\my proj"');
  });
});

/** 메모리 전송(클라이언트 단위 시험) */
function memoryTransport(handler: (msg: Record<string, unknown>, reply: (m: unknown) => void) => void): McpTransport {
  const lines: ((l: string) => void)[] = [];
  const closes: ((r: string) => void)[] = [];
  return {
    send: (line) => handler(JSON.parse(line) as Record<string, unknown>, (m) => setTimeout(() => lines.forEach((l) => l(JSON.stringify(m))), 0)),
    onLine: (l) => lines.push(l),
    onClose: (c) => closes.push(c),
    close: () => {
      closes.forEach((c) => c("닫음"));
      return Promise.resolve();
    },
  };
}

describe("MCP 클라이언트(메모리)", () => {
  it("규약 버전이 다르거나 도구가 없으면 거부", async () => {
    const make = (result: unknown) =>
      new McpClient(memoryTransport((m, reply) => (m["id"] !== undefined ? reply({ jsonrpc: "2.0", id: m["id"], result }) : undefined)));
    await expect(make({ protocolVersion: "1999-01-01", capabilities: { tools: {} } }).initialize("t", 1000)).rejects.toThrow("지원하지 않는 MCP 규약 버전");
    await expect(make({ protocolVersion: "2025-06-18", capabilities: {} }).initialize("t", 1000)).rejects.toThrow("도구(tools)");
    await expect(make({ nope: 1 }).initialize("t", 1000)).rejects.toThrow("모양이 틀립니다");
  });

  it("원격 오류·시간 초과·중지·닫힘", async () => {
    const silent = new McpClient(memoryTransport(() => undefined));
    await expect(silent.request("x", {}, { timeoutMs: 50 })).rejects.toMatchObject({ code: "timeout" });
    const ac = new AbortController();
    const p = silent.request("x", {}, { timeoutMs: 5000, signal: ac.signal });
    ac.abort();
    await expect(p).rejects.toMatchObject({ code: "cancelled" });
    const erring = new McpClient(memoryTransport((m, reply) => reply({ jsonrpc: "2.0", id: m["id"], error: { code: -1, message: "안 됨" } })));
    await expect(erring.request("x", {}, { timeoutMs: 1000 })).rejects.toMatchObject({ code: "remote", message: expect.stringContaining("안 됨") });
    const t = memoryTransport(() => undefined);
    const closing = new McpClient(t);
    const pending = closing.request("x", {}, { timeoutMs: 5000 });
    await t.close();
    await expect(pending).rejects.toBeInstanceOf(McpError);
  });

  it("결과 글: text 만, 나머지는 종류만", () => {
    expect(resultText({ content: [{ type: "image" }, { type: "text", text: "a" }] })).toBe("(지원하지 않는 내용: image)\na");
  });
});

describe.runIf(windows)("MCP 서버(실제 프로세스, 가짜 서버)", () => {
  let project: TempProject;
  let data: TempProject;
  let hub: McpHub | undefined;
  beforeAll(() => {
    project = tempProject({ "a.txt": "x" });
    data = tempProject();
  });
  afterAll(() => {
    project.cleanup();
    data.cleanup();
  });
  afterEach(async () => {
    await hub?.close();
    hub = undefined;
  });

  const newHub = (secrets: Record<string, string> = {}) =>
    (hub = new McpHub({ projectRoot: project.root, dataDir: data.base, readSecret: (n) => secrets[n] }));
  const ctx = (settings: Settings, signal?: AbortSignal) => ({ ...project.ctx(), settings, ...(signal === undefined ? {} : { signal }) });

  it("목록(쪽 나눔)·이름 규칙·기본 등급 exec·readOnlyHint 를 믿지 않음·ping 답·sampling 거절", async () => {
    const settings = withServers([server({ grades: { whoami: "read" } })]);
    const result = await newHub().tools(settings);
    expect(result.tools.map((t) => t.name)).toEqual(["fake__echo", "fake__fail", "fake__whoami", "fake__sleep", "fake__crash", "fake__image"]);
    expect(result.notices.join("\n")).toContain("bad name!");
    const echo = result.tools[0];
    if (echo === undefined) throw new Error("echo 없음");
    expect(await echo.classify({ text: "a" }, ctx(settings))).toMatchObject({ grade: "exec", reason: expect.stringContaining("믿지 않는다") });
    expect(await result.tools[2]?.classify({}, ctx(settings))).toMatchObject({ grade: "read" });
    expect(toToolDefinition(echo).parameters).toEqual({ type: "object", properties: { text: { type: "string" } }, required: ["text"] });
    expect(echo.input.safeParse({}).success).toBe(false);
    const r = await echo.run({ text: "안녕" }, ctx(settings));
    expect(r).toMatchObject({ ok: true, output: "echo: 안녕 (ping ok)" });
  }, 60000);

  it("작업 폴더는 프로젝트 밖, {projectRoot} 인자, secretEnv, isError·이미지", async () => {
    const settings = withServers([server({ secretEnv: { FAKE_TOKEN: "fake-token" } })]);
    const result = await newHub({ "fake-token": "tok-777" }).tools(settings);
    expect(result.secrets).toEqual(["tok-777"]);
    const byName = new Map(result.tools.map((t) => [t.name, t]));
    const who = JSON.parse((await byName.get("fake__whoami")?.run({}, ctx(settings)))?.output ?? "{}") as { cwd: string; argv: string[]; token: string };
    expect(path.resolve(who.cwd).toLowerCase()).toBe(path.join(data.base, "mcp", "fake").toLowerCase());
    expect(who.argv).toEqual([`--root=${project.root}`]);
    expect(who.token).toBe("tok-777");
    expect(await byName.get("fake__fail")?.run({}, ctx(settings))).toMatchObject({ ok: false, output: "일부러 실패" });
    expect((await byName.get("fake__image")?.run({}, ctx(settings)))?.output).toBe("(지원하지 않는 내용: image)\n설명");
  }, 60000);

  it("호출 시간 초과·중지", async () => {
    const settings = withServers([server({ callTimeoutMs: 500 })]);
    const tools = (await newHub().tools(settings)).tools;
    const sleep = tools.find((t) => t.name === "fake__sleep");
    expect(await sleep?.run({}, ctx(settings))).toMatchObject({ ok: false, output: expect.stringContaining("시간 초과") });
    await hub?.close();
    const slow = withServers([server({ callTimeoutMs: 20000 })]);
    const tools2 = (await newHub().tools(slow)).tools;
    const ac = new AbortController();
    const running = tools2.find((t) => t.name === "fake__sleep")?.run({}, ctx(slow, ac.signal));
    setTimeout(() => ac.abort(), 300);
    expect(await running).toMatchObject({ ok: false, output: expect.stringContaining("중지") });
  }, 60000);

  it("서버가 죽으면 다시 띄우고, 연속 3번이면 끈다", async () => {
    const settings = withServers([server()]);
    const h = newHub();
    const tools = new Map((await h.tools(settings)).tools.map((t) => [t.name, t]));
    const pidOf = async () => (JSON.parse((await tools.get("fake__whoami")?.run({}, ctx(settings)))?.output ?? "{}") as { pid: number }).pid;
    const first = await pidOf();
    for (let i = 0; i < MCP_MAX_FAILURES; i++) {
      const r = await tools.get("fake__crash")?.run({}, ctx(settings));
      expect(r?.ok).toBe(false);
    }
    expect(await waitFor(() => !alive(first))).toBe(true);
    const off = await tools.get("fake__echo")?.run({ text: "a" }, ctx(settings));
    expect(off).toMatchObject({ ok: false, output: expect.stringContaining(`연속 ${MCP_MAX_FAILURES}번 실패`) });
  }, 60000);

  it("한 번 죽은 뒤 다시 띄우고, 성공하면 셈을 다시 한다", async () => {
    const settings = withServers([server()]);
    const tools = new Map((await newHub().tools(settings)).tools.map((t) => [t.name, t]));
    await tools.get("fake__crash")?.run({}, ctx(settings));
    expect(await tools.get("fake__echo")?.run({ text: "b" }, ctx(settings))).toMatchObject({ ok: true });
  }, 60000);

  it("규약 버전이 다른 서버·도구가 없는 서버는 싣지 않고 알린다, stdout 잡음은 버린다", async () => {
    const settings = withServers([
      server({ id: "old" }, { FAKE_MCP_MODE: "bad_version" }),
      server({ id: "notools" }, { FAKE_MCP_MODE: "no_tools" }),
      server({ id: "noisy" }, { FAKE_MCP_MODE: "stdout_noise" }),
    ]);
    const result = await newHub().tools(settings);
    expect(result.tools.every((t) => t.name.startsWith("noisy__"))).toBe(true);
    expect(result.tools.length).toBe(6);
    expect(result.notices.join("\n")).toMatch(/old 의 도구를 싣지 않았습니다: 지원하지 않는 MCP 규약 버전/);
    expect(result.notices.join("\n")).toMatch(/notools 의 도구를 싣지 않았습니다: 이 서버는 도구/);
  }, 60000);

  it("없는 실행 파일은 시작 실패로 알린다", async () => {
    const settings = withServers([server({ command: "C:\\no\\such\\server.exe", startTimeoutMs: 5000 })]);
    const result = await newHub().tools(settings);
    expect(result.tools).toEqual([]);
    expect(result.notices.join("\n")).toContain("fake 의 도구를 싣지 않았습니다");
  }, 60000);

  it("닫으면 서버 프로세스가 끝난다", async () => {
    const settings = withServers([server()]);
    const h = newHub();
    const who = (await h.tools(settings)).tools.find((t) => t.name === "fake__whoami");
    const pid = (JSON.parse((await who?.run({}, ctx(settings)))?.output ?? "{}") as { pid: number }).pid;
    expect(alive(pid)).toBe(true);
    await h.close();
    hub = undefined;
    expect(await waitFor(() => !alive(pid))).toBe(true);
  }, 60000);
});

describe.runIf(windows)("에이전트 루프에서 MCP 도구", () => {
  let home: TempProject;
  let project: TempProject | undefined;
  const savedHome = process.env.CODEAGENT_HOME;
  beforeAll(() => {
    home = tempProject();
    process.env.CODEAGENT_HOME = home.base;
  });
  afterAll(() => {
    if (savedHome === undefined) delete process.env.CODEAGENT_HOME;
    else process.env.CODEAGENT_HOME = savedHome;
    home.cleanup();
  });
  afterEach(() => {
    project?.cleanup();
    project = undefined;
  });

  function run(settings: Settings, provider: ScriptedProvider, extra: Record<string, unknown> = {}) {
    const events: TaskEvent[] = [];
    const requests: ApprovalRequest[] = [];
    const profile = settings.profiles["gemma-small"];
    if (profile === undefined) throw new Error("프로필 없음");
    const agent = new Agent({
      projectRoot: project?.root ?? "",
      settings,
      provider,
      profile,
      modelLabel: "fake",
      mode: "auto",
      plan: false,
      approver: (r: ApprovalRequest): Promise<ApprovalAnswer> => {
        requests.push(r);
        return Promise.resolve({ approved: true });
      },
      dirs: { configDir: path.join(home.base, "config"), dataDir: path.join(home.base, "data") },
      onEvent: (e) => events.push(e),
      ...extra,
    });
    return { agent, events, requests };
  }

  it("자동 모드에서도 등급을 정하지 않은 MCP 도구는 승인, 등급 read 는 자동, 비밀값은 로그에서 가린다, 작업 뒤 서버를 닫는다", async () => {
    project = tempProject({ "a.txt": "x" });
    const settings = withServers([server({ grades: { whoami: "read" }, secretEnv: { FAKE_TOKEN: "fake-token" } })]);
    const provider = new ScriptedProvider([call("fake__echo", { text: "hi" }), call("fake__whoami", {}), answer("끝")]);
    const { agent, events, requests } = run(settings, provider, { readSecret: (n: string) => (n === "fake-token" ? "tok-secret-9" : undefined) });
    const result = await agent.run("MCP 도구를 써라");
    expect(result.status).toBe("done");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual(expect.arrayContaining(["fake__echo", "read_file"]));
    const calls = events.flatMap((e) => (e.type === "tool_call" ? [`${e.tool}:${e.grade}:${e.action}`] : []));
    expect(calls).toEqual(["fake__echo:exec:ask", "fake__whoami:read:auto"]);
    expect(requests.map((r) => r.tool)).toEqual(["fake__echo"]);
    const whoResult = events.find((e) => e.type === "tool_result" && e.tool === "fake__whoami");
    const pid = whoResult?.type === "tool_result" ? (JSON.parse(whoResult.output.replace("tok-secret-9", "x")) as { pid: number }).pid : 0;
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(result.logFile, "utf8")).not.toContain("tok-secret-9");
    expect(await waitFor(() => !alive(pid))).toBe(true);
  }, 60000);

  it("끈 서버는 띄우지 않는다", async () => {
    project = tempProject({ "a.txt": "x" });
    const settings = withServers([server()], ["fake"]);
    const provider = new ScriptedProvider([answer("끝")]);
    await run(settings, provider).agent.run("아무것도 하지 마라");
    expect(provider.requests[0]?.tools?.some((t) => t.name.startsWith("fake__"))).toBe(false);
  }, 60000);
});
