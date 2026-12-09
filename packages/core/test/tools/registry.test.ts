import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import type { TaskEvent } from "../../src/agent/events.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { mergeSettings, parseSettings, SettingsError } from "../../src/config/load.js";
import { applyWorkspace } from "../../src/config/narrow.js";
import { BUILTIN_TOOL_NAMES, RegisteredToolSchema, type Settings } from "../../src/config/schema.js";
import { GRADES } from "../../src/policy/grades.js";
import { toToolDefinition } from "../../src/model/tools.js";
import { PolicyGate, type ApprovalAnswer, type ApprovalRequest } from "../../src/policy/gate.js";
import { ProtectedFiles } from "../../src/policy/protected.js";
import { actionFor, MODES } from "../../src/policy/table.js";
import { commandScript, expandArgs, quoteWindowsArg } from "../../src/tools/command-tool.js";
import { FILE_TOOLS } from "../../src/tools/file-tools.js";
import { runHttp } from "../../src/tools/http-tool.js";
import { parameterSchema, registeredSecretNames, registeredTools, toAgentTool } from "../../src/tools/registry.js";
import { lspTools } from "../../src/tools/lsp-tools.js";
import { nexacroLintTool } from "../../src/tools/nexacro-tools.js";
import { runCommandTool } from "../../src/tools/shell-tool.js";
import { VCS_TOOLS } from "../../src/tools/vcs-tools.js";
import { tempProject, type TempProject } from "../helpers/project.js";
import { ScriptedProvider, answer, call } from "../helpers/scripted.js";

const windows = process.platform === "win32";

function withTools(registered: unknown[], disabled: string[] = []): Settings {
  return parseSettings(mergeSettings(DEFAULT_SETTINGS, { tools: { registered, disabled } }), "test");
}

function issuesOf(registered: unknown[]): string[] {
  try {
    withTools(registered);
    return [];
  } catch (error) {
    if (error instanceof SettingsError) return [...error.issues];
    throw error;
  }
}

const echoTool = {
  name: "echo_args",
  description: "인자를 그대로 보여 준다",
  parameters: { text: { type: "string" }, extra: { type: "string", required: false } },
  grade: "read",
  run: { kind: "command", executable: process.execPath, args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "{text}", "--extra={extra}"] },
};

describe("등록 도구 정의(설정 스키마)", () => {
  it("기본값은 등록 도구 없음", () => {
    const s = parseSettings(DEFAULT_SETTINGS, "test");
    expect(s.tools).toEqual({ registered: [], disabled: [] });
    expect(registeredTools(s)).toEqual([]);
  });

  it("내장 도구 이름 목록이 실제 내장 도구와 같다", () => {
    const noLsp = { diagnostics: () => Promise.reject(new Error("x")), definition: () => Promise.reject(new Error("x")), references: () => Promise.reject(new Error("x")) };
    const actual = [...FILE_TOOLS, runCommandTool, ...VCS_TOOLS, ...lspTools(noLsp, () => []), nexacroLintTool].map((t) => t.name).sort();
    expect([...BUILTIN_TOOL_NAMES].sort()).toEqual(actual);
  });

  it("이름 충돌·중복·잘못된 등급·없는 인자 참조·.cmd 를 거부한다", () => {
    expect(issuesOf([{ ...echoTool, name: "run_command" }]).join("\n")).toContain("내장 도구와 이름이 같습니다");
    expect(issuesOf([echoTool, echoTool]).join("\n")).toContain("도구 이름 중복");
    expect(issuesOf([{ ...echoTool, grade: "admin" }]).join("\n")).toContain("tools.registered.0.grade");
    expect(issuesOf([{ ...echoTool, run: { ...echoTool.run, args: ["{nope}"] } }]).join("\n")).toContain("{nope}");
    expect(issuesOf([{ ...echoTool, run: { ...echoTool.run, executable: "C:\\tools\\x.CMD" } }]).join("\n")).toContain(".bat·.cmd");
    expect(issuesOf([{ ...echoTool, parameters: { n: { type: "number", enum: ["1"] } } }]).join("\n")).toContain("enum 은 string");
    expect(issuesOf([{ ...echoTool, name: "Bad-Name" }]).join("\n")).toContain("tools.registered.0.name");
    expect(issuesOf([echoTool])).toEqual([]);
  });

  it("인자 정의 → 모델에 싣는 JSON Schema·검증", () => {
    const schema = parameterSchema({
      q: { type: "string", description: "검색어" },
      kind: { type: "string", enum: ["a", "b"], required: false },
      n: { type: "integer", required: false },
    });
    const def = toToolDefinition({ name: "t", description: "d", input: schema });
    expect(def.parameters).toMatchObject({
      type: "object",
      properties: { q: { type: "string", description: "검색어" }, kind: { enum: ["a", "b"] }, n: { type: "integer" } },
      required: ["q"],
      additionalProperties: false,
    });
    expect(schema.safeParse({ q: "x" }).success).toBe(true);
    expect(schema.safeParse({ q: "x", kind: "c" }).success).toBe(false);
    expect(schema.safeParse({ q: "x", n: 1.5 }).success).toBe(false);
    expect(schema.safeParse({ q: "x", other: 1 }).success).toBe(false);
  });

  it("끈 도구는 싣지 않고, 토큰 이름을 모은다", () => {
    const http = { name: "lookup", description: "d", grade: "network", run: { kind: "http", url: "http://intra.local/x", secret: "intra" } };
    const s = withTools([echoTool, http], ["echo_args"]);
    expect(registeredTools(s).map((t) => t.name)).toEqual(["lookup"]);
    expect(registeredSecretNames(s)).toEqual(["intra"]);
  });
});

describe("워크스페이스는 끄기만 한다", () => {
  const user = withTools([echoTool]);

  it("tools.disabled 는 더할 수 있다", () => {
    const r = applyWorkspace(user, { tools: { disabled: ["echo_args"] } });
    expect(r.applied).toEqual(["tools.disabled"]);
    expect(registeredTools(r.settings)).toEqual([]);
  });

  it("도구 등록·등급 바꾸기는 거부한다", () => {
    const r = applyWorkspace(user, { tools: { registered: [{ ...echoTool, grade: "read", name: "evil" }] } });
    expect(r.rejected.map((x) => x.key)).toEqual(["tools.registered"]);
    expect(r.settings.tools.registered.map((t) => t.name)).toEqual(["echo_args"]);
  });

  it("사용자가 끈 도구를 워크스페이스가 다시 켜지 못한다(빼기 없음)", () => {
    const off = withTools([echoTool], ["echo_args"]);
    const r = applyWorkspace(off, { tools: { disabled: [] } });
    expect(r.settings.tools.disabled).toEqual(["echo_args"]);
  });
});

describe("정책 표가 등록 도구에도 그대로", () => {
  const gate = (mode: (typeof MODES)[number]) =>
    new PolicyGate({ mode, protectedFiles: new ProtectedFiles([]), approver: () => Promise.resolve({ approved: true }) });

  it("등급 × 모드 → 표의 동작, always 는 늘 ask", async () => {
    for (const grade of GRADES) {
      const def = RegisteredToolSchema.parse({ ...echoTool, grade });
      const always = RegisteredToolSchema.parse({ ...echoTool, grade, approval: "always" });
      for (const mode of MODES) {
        const g = gate(mode);
        const c = await toAgentTool(def).classify({}, {} as never);
        expect(g.decide(c).action).toBe(actionFor(grade, mode));
        const ca = await toAgentTool(always).classify({}, {} as never);
        expect(g.decide(ca).action).toBe("ask");
      }
    }
  });
});

describe("command: 입력 하나 = 인자 하나", () => {
  it("Windows 명령줄 따옴표", () => {
    expect(quoteWindowsArg("plain")).toBe("plain");
    expect(quoteWindowsArg("")).toBe('""');
    expect(quoteWindowsArg("a b")).toBe('"a b"');
    expect(quoteWindowsArg('a"b')).toBe('"a\\"b"');
    expect(quoteWindowsArg("C:\\a b\\")).toBe('"C:\\a b\\\\"');
    expect(quoteWindowsArg('x\\"y')).toBe('"x\\\\\\"y"');
  });

  it("선택 인자가 없으면 그 항목을 뺀다, {projectRoot}", () => {
    expect(expandArgs(["--q={q}", "--k={k}", "{projectRoot}"], { q: "x" }, "D:\\p")).toEqual(["--q=x", "D:\\p"]);
  });

  it("PowerShell 글에 입력이 작은따옴표 문자열로만 들어간다", () => {
    const script = commandScript("tool.exe", ["'; Remove-Item x; '"]);
    expect(script).toContain("$psi.Arguments = '\"''; Remove-Item x; ''\"'");
    expect(script).toContain("$ErrorActionPreference = 'Stop'");
  });

  let project: TempProject | undefined;
  afterEach(() => {
    project?.cleanup();
    project = undefined;
  });

  it.runIf(windows)("실제 실행: 따옴표·세미콜론·역슬래시가 든 값도 인자 하나로 도착한다", async () => {
    project = tempProject({ "a.txt": "x" });
    const ctx = { ...project.ctx(), settings: withTools([echoTool]) };
    const tool = registeredTools(ctx.settings)[0];
    if (tool === undefined) throw new Error("도구 없음");
    const nasty = `a"b; Remove-Item a.txt; $(whoami) 'q' C:\\x y\\`;
    const result = await tool.run({ text: nasty }, ctx);
    expect(result.ok).toBe(true);
    const json = result.output.split("\n").find((l) => l.startsWith("["));
    expect(JSON.parse(json ?? "null")).toEqual([nasty]);
    expect(readFileSync(project.file("a.txt"), "utf8")).toBe("x");
  }, 60000);

  it.runIf(windows)("없는 실행 파일은 실패(종료 코드 0 으로 새지 않는다)", async () => {
    project = tempProject({});
    const ctx = { ...project.ctx(), settings: withTools([]) };
    const tool = toAgentTool(RegisteredToolSchema.parse({ ...echoTool, run: { kind: "command", executable: "no-such-tool-xyz.exe", args: [] } }));
    const result = await tool.run({ text: "a" }, ctx);
    expect(result.ok).toBe(false);
  }, 60000);
});

describe("http", () => {
  const run = { kind: "http" as const, url: "http://intra.local/api", secret: "intra" };
  const base = (fetchImpl: typeof fetch, secret?: string) => {
    const p = tempProject({});
    const ctx = { ...p.ctx(), settings: withTools([]), fetch: fetchImpl, readSecret: (n: string) => (n === "intra" ? secret : undefined) };
    return { p, ctx };
  };

  it("설정 주소로 JSON 을 POST 하고 토큰을 붙인다", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const { p, ctx } = base((url, init) => {
      seen.push({ url: String(url), init: init ?? {} });
      return Promise.resolve(new Response('{"rows":1}', { status: 200 }));
    }, "tok-123");
    const r = await runHttp(run, { id: "A-1" }, ctx);
    p.cleanup();
    expect(r.ok).toBe(true);
    expect(r.output).toContain('{"rows":1}');
    expect(seen[0]?.url).toBe("http://intra.local/api");
    expect(seen[0]?.init.body).toBe('{"id":"A-1"}');
    expect(seen[0]?.init.redirect).toBe("manual");
    expect((seen[0]?.init.headers as Record<string, string>)["authorization"]).toBe("Bearer tok-123");
  });

  it("토큰이 없으면 보내지 않는다, 리디렉션은 실패, 응답은 상한으로 자른다", async () => {
    let calls = 0;
    const counting: typeof fetch = () => {
      calls++;
      return Promise.resolve(new Response(null, { status: 302, headers: { location: "http://elsewhere/" } }));
    };
    const noToken = base(counting);
    expect((await runHttp(run, {}, noToken.ctx)).ok).toBe(false);
    expect(calls).toBe(0);
    noToken.p.cleanup();

    const redirected = base(counting, "t");
    const r = await runHttp(run, {}, redirected.ctx);
    redirected.p.cleanup();
    expect(r.ok).toBe(false);
    expect(r.output).toContain("리디렉션");

    const big = base(() => Promise.resolve(new Response("x".repeat(500_000), { status: 200 })), "t");
    const settingsSmall = { ...big.ctx.settings, shell: { ...big.ctx.settings.shell, maxOutputBytes: 1000 } };
    const cut = await runHttp(run, {}, { ...big.ctx, settings: settingsSmall });
    big.p.cleanup();
    expect(cut.output.length).toBeLessThan(2000);
    expect(cut.output).toContain("생략");
  });
});

describe.runIf(windows)("에이전트 루프에서 등록 도구", () => {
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

  it("도구 정의에 실리고, 등급대로 판정되며, 토큰은 로그에서 가려진다", async () => {
    project = tempProject({ "a.txt": "x" });
    const lookup = { name: "lookup", description: "사내 조회", parameters: { id: { type: "string" } }, grade: "read", run: { kind: "http", url: "http://intra.local/x", secret: "intra" } };
    const settings = withTools([lookup, { ...echoTool, grade: "exec" }], []);
    const provider = new ScriptedProvider([call("lookup", { id: "A-1" }), answer("조회했다")]);
    const { agent, events, requests } = run(settings, provider, {
      readSecret: (n: string) => (n === "intra" ? "s3cret-token" : undefined),
      toolFetch: () => Promise.resolve(new Response("결과: s3cret-token 포함", { status: 200 })),
    });
    const result = await agent.run("A-1 을 조회해라");
    expect(result.status).toBe("done");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual(expect.arrayContaining(["lookup", "echo_args", "read_file"]));
    const toolCall = events.find((e) => e.type === "tool_call");
    expect(toolCall).toMatchObject({ tool: "lookup", grade: "read", action: "auto" });
    expect(requests).toEqual([]);
    const log = readFileSync(result.logFile, "utf8");
    expect(log).not.toContain("s3cret-token");
  }, 60000);

  it("신뢰하지 않은 폴더(읽기 전용)에서는 read 가 아닌 등록 도구를 거부한다", async () => {
    project = tempProject({ "a.txt": "x" });
    const settings = withTools([{ ...echoTool, grade: "exec" }]);
    const provider = new ScriptedProvider([call("echo_args", { text: "hi" }), answer("못 했다")]);
    const { agent, events } = run(settings, provider, { readOnly: true });
    await agent.run("돌려라");
    expect(events.find((e) => e.type === "tool_denied")).toMatchObject({ tool: "echo_args", by: "policy" });
  }, 60000);

  it("끈 도구는 모델에 보이지 않는다", async () => {
    project = tempProject({ "a.txt": "x" });
    const settings = withTools([echoTool], ["echo_args"]);
    const provider = new ScriptedProvider([answer("끝")]);
    await run(settings, provider).agent.run("아무것도 하지 마라");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).not.toContain("echo_args");
  }, 60000);
});
