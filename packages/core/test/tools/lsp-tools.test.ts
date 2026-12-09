import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import type { TaskEvent } from "../../src/agent/events.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { mergeSettings, parseSettings } from "../../src/config/load.js";
import { applyWorkspace } from "../../src/config/narrow.js";
import type { Settings } from "../../src/config/schema.js";
import { toToolDefinition } from "../../src/model/tools.js";
import type { ApprovalAnswer } from "../../src/policy/gate.js";
import { actionFor, MODES } from "../../src/policy/table.js";
import {
  formatDiagnostics,
  formatLocations,
  lspTools,
  newErrors,
  type EditorLsp,
  type LspDiagnostic,
  type LspFileDiagnostics,
  type LspLocations,
} from "../../src/tools/lsp-tools.js";
import { settings as baseSettings, tempProject, type TempProject } from "../helpers/project.js";
import { ScriptedProvider, answer, call } from "../helpers/scripted.js";

const err = (message: string, line = 1, extra: Partial<LspDiagnostic> = {}): LspDiagnostic => ({ severity: "error", line, column: 1, message, source: "ts", ...extra });

/** 가짜 편집기 언어 기능: 부른 요청을 남기고, 정해 둔 답을 준다 */
class FakeLsp implements EditorLsp {
  readonly calls: { kind: string; request: unknown }[] = [];
  /** 경로 → 진단(편집 전·뒤를 차례로 꺼낸다 — 하나 남으면 되풀이) */
  readonly diags = new Map<string, LspFileDiagnostics[]>();
  locations: LspLocations = { status: "ok", locations: [], outside: 0 };
  diagnostics(request: { paths: string[]; waitMs: number; fresh: boolean }): Promise<{ files: LspFileDiagnostics[] }> {
    this.calls.push({ kind: "diagnostics", request });
    return Promise.resolve({
      files: request.paths.map((p) => {
        const queue = this.diags.get(p) ?? [];
        const next = queue.length > 1 ? queue.shift() : queue[0];
        return next ?? { path: p, status: "quiet", diagnostics: [] };
      }),
    });
  }
  definition(request: unknown): Promise<LspLocations> {
    this.calls.push({ kind: "definition", request });
    return Promise.resolve(this.locations);
  }
  references(request: unknown): Promise<LspLocations> {
    this.calls.push({ kind: "references", request });
    return Promise.resolve(this.locations);
  }
}

describe("LSP 도구 결과 글", () => {
  it("진단: 심각도 순, hint 는 빼고, quiet·no_language·missing 은 오류 없음과 다르게 말한다", () => {
    const text = formatDiagnostics(
      [
        { path: "a.ts", status: "ok", diagnostics: [{ severity: "warning", line: 3, column: 2, message: "w" }, err("타입 오류", 5, { code: "2322" }), { severity: "hint", line: 1, column: 1, message: "h" }] },
        { path: "b.ts", status: "ok", diagnostics: [] },
        { path: "c.ts", status: "quiet", diagnostics: [] },
        { path: "d.xyz", status: "no_language", languageId: "plaintext", diagnostics: [] },
        { path: "e.ts", status: "missing", diagnostics: [] },
      ],
      3000,
      10,
    );
    expect(text).toBe(
      [
        "a.ts: 오류 1 · 경고 1 · 정보 0",
        "  5:1 [error] 타입 오류 (ts 2322)",
        "  3:2 [warning] w",
        "b.ts: 오류·경고 없음",
        "c.ts: 진단을 받지 못했다(3000ms 동안 언어 서버의 진단 변경이 없었다 — 오류가 없거나, 이 형식을 보는 언어 서버가 없다)",
        "d.xyz: 이 파일 형식(plaintext)에는 편집기 언어 기능이 없다 — 진단을 알 수 없다",
        "e.ts: 파일이 없다",
      ].join("\n"),
    );
    expect(formatDiagnostics([{ path: "x.ts", status: "quiet", inTab: false, diagnostics: [] }], 5, 5)).toContain("편집기 탭에 열려 있지 않다");
    const many = formatDiagnostics([{ path: "a.ts", status: "ok", diagnostics: [err("1"), err("2"), err("3")] }], 1, 2);
    expect(many).toContain("… 진단 1개 생략(상한 2)");
  });

  it("위치: 프로젝트 밖·.. ·역슬래시·.agentignore 는 경로 없이 개수만, 중복 제거", () => {
    const project = tempProject({ "src/a.ts": "x", "secret/k.ts": "x", ".agentignore": "secret/\n" });
    try {
      const fs = project.ctx().fs;
      const text = formatLocations(
        fs,
        {
          status: "ok",
          outside: 2,
          locations: [
            { path: "src/a.ts", line: 1, column: 5, preview: "  export function greet() {" },
            { path: "src/a.ts", line: 1, column: 5 },
            { path: "../outside.ts", line: 1, column: 1 },
            { path: "src\\a.ts", line: 1, column: 1 },
            { path: "secret/k.ts", line: 2, column: 1 },
          ],
        },
        "정의",
        10,
      );
      expect(text).toBe(["정의 1곳:", "  src/a.ts:1:5  export function greet() {", "프로젝트 밖이나 열 수 없는 곳 5곳(라이브러리·타입 선언 등 — 경로는 알리지 않는다)"].join("\n"));
      expect(text).not.toContain("secret");
      expect(formatLocations(fs, { status: "ok", outside: 0, locations: [] }, "참조", 10)).toBe("참조를 찾지 못했다");
      expect(formatLocations(fs, { status: "no_language", outside: 0, locations: [] }, "참조", 10)).toContain("언어 기능이 없다");
    } finally {
      project.cleanup();
    }
  });

  it("새 오류: 메시지·출처·코드 묶음으로 세고 줄 번호는 보지 않는다", () => {
    const before = [err("A", 1), err("A", 9), err("B", 3), { ...err("W"), severity: "warning" as const }];
    const after = [err("A", 2), err("B", 4), err("A", 10), err("A", 20), err("C", 5), { ...err("W2"), severity: "warning" as const }];
    expect(newErrors(before, after).map((d) => `${d.message}@${d.line}`)).toEqual(["A@20", "C@5"]);
  });
});

describe("LSP 도구(가짜 편집기)", () => {
  let project: TempProject;
  beforeAll(() => {
    project = tempProject({ "src/lib.ts": "export function greet(name: string) {\n  return `hi ${name}`;\n}\n", "src/main.ts": 'import { greet } from "./lib";\nconsole.log(greet("x"));\n' });
  });
  afterAll(() => project.cleanup());

  it("등급은 read — 어떤 모드에서도 묻지 않는다", async () => {
    const tools = lspTools(new FakeLsp(), () => []);
    for (const tool of tools) {
      const c = await tool.classify({ path: "src/main.ts", line: 1, symbol: "greet" }, project.ctx());
      expect(c.grade).toBe("read");
      for (const mode of MODES) expect(actionFor(c.grade, mode)).toBe("auto");
    }
    expect(toToolDefinition(tools[1] as never).parameters).toMatchObject({ required: ["path", "line"] });
  });

  it("symbol 로 열을 정한다, 그 줄에 없으면 줄 내용을 보여 주고 부르지 않는다", async () => {
    const lsp = new FakeLsp();
    lsp.locations = { status: "ok", outside: 1, locations: [{ path: "src/lib.ts", line: 1, column: 17, preview: "export function greet(name: string) {" }] };
    const [, def, refs] = lspTools(lsp, () => []);
    const r = await def?.run({ path: "src/main.ts", line: 2, symbol: "greet" }, project.ctx());
    expect(r).toMatchObject({ ok: true });
    expect(r?.output).toContain("src/lib.ts:1:17");
    expect(r?.output).toContain("프로젝트 밖이나 열 수 없는 곳 1곳");
    expect(lsp.calls.at(-1)).toEqual({ kind: "definition", request: { path: "src/main.ts", line: 2, column: 13, waitMs: 3000 } });
    const miss = await refs?.run({ path: "src/main.ts", line: 1, symbol: "nope" }, project.ctx());
    expect(miss).toMatchObject({ ok: false, output: expect.stringContaining('import { greet } from "./lib";') });
    expect(await refs?.run({ path: "src/main.ts", line: 9, symbol: "greet" }, project.ctx())).toMatchObject({ ok: false, output: expect.stringContaining("줄 9 없음") });
    expect(await refs?.run({ path: "../x.ts", line: 1, column: 1 }, project.ctx())).toMatchObject({ ok: false });
    expect(lsp.calls.filter((c) => c.kind === "references")).toHaveLength(0);
  });

  it("diagnostics: 경로를 빼면 이번 작업에서 바꾼 파일, 없으면 실패, 편집기 오류는 실패 결과로", async () => {
    const lsp = new FakeLsp();
    lsp.diags.set("src/lib.ts", [{ path: "src/lib.ts", status: "ok", diagnostics: [err("타입 오류")] }]);
    const [diag] = lspTools(lsp, () => ["src/lib.ts"]);
    expect((await diag?.run({}, project.ctx()))?.output).toContain("src/lib.ts: 오류 1");
    expect(lsp.calls[0]?.request).toEqual({ paths: ["src/lib.ts"], waitMs: 3000, fresh: false });
    const [none] = lspTools(lsp, () => []);
    expect(await none?.run({}, project.ctx())).toMatchObject({ ok: false });
    const broken: EditorLsp = { ...lsp, diagnostics: () => Promise.reject(new Error("연결 끊김")), definition: lsp.definition.bind(lsp), references: lsp.references.bind(lsp) };
    expect(await lspTools(broken, () => [])[0]?.run({ paths: ["src/lib.ts"] }, project.ctx())).toMatchObject({ ok: false, output: expect.stringContaining("연결 끊김") });
  });
});

describe("설정", () => {
  it("기본값, 워크스페이스는 편집 뒤 진단 켜고 끄기만", () => {
    expect(baseSettings.lsp).toEqual({ diagnosticsAfterEdit: true, waitMs: 3000, maxItems: 30 });
    const r = applyWorkspace(baseSettings, { lsp: { diagnosticsAfterEdit: false, waitMs: 60000 } });
    expect(r.settings.lsp.diagnosticsAfterEdit).toBe(false);
    expect(r.rejected.map((x) => x.key)).toEqual(["lsp.waitMs"]);
  });
});

describe("에이전트 루프", () => {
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

  function run(settings: Settings, provider: ScriptedProvider, lsp?: EditorLsp) {
    const events: TaskEvent[] = [];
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
      approver: (): Promise<ApprovalAnswer> => Promise.resolve({ approved: true }),
      dirs: { configDir: path.join(home.base, "config"), dataDir: path.join(home.base, "data") },
      onEvent: (e) => events.push(e),
      ...(lsp === undefined ? {} : { lsp }),
    });
    return { agent, events };
  }

  const resultOf = (events: TaskEvent[], tool: string): string => {
    const e = events.find((x) => x.type === "tool_result" && x.tool === tool);
    return e?.type === "tool_result" ? e.output : "";
  };

  it("편집기가 없으면(CLI·평가) LSP 도구를 싣지 않는다", async () => {
    project = tempProject({ "a.ts": "x" });
    const provider = new ScriptedProvider([answer("끝")]);
    await run(baseSettings, provider).agent.run("아무것도");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).not.toContain("diagnostics");
  });

  it("편집 뒤 새 오류만 결과 끝에 붙인다(원래 있던 오류는 빼고), 편집 전은 기다리지 않는 조회, 편집 뒤는 fresh", async () => {
    project = tempProject({ "a.ts": "let a = 1;\n" });
    const lsp = new FakeLsp();
    lsp.diags.set("a.ts", [
      { path: "a.ts", status: "ok", diagnostics: [err("원래 오류", 9)] },
      { path: "a.ts", status: "ok", diagnostics: [err("원래 오류", 10), err("새 오류", 1, { code: "2322" })] },
    ]);
    const provider = new ScriptedProvider([call("edit_file", { path: "a.ts", old_text: "1", new_text: "'x'" }), call("diagnostics", {}), answer("끝")]);
    const { agent, events } = run(baseSettings, provider, lsp);
    expect((await agent.run("a.ts 를 고쳐라")).status).toBe("done");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toEqual(expect.arrayContaining(["diagnostics", "find_definition", "find_references"]));
    const edit = resultOf(events, "edit_file");
    expect(edit).toContain("[편집 뒤 진단 — 편집기 언어 기능]");
    expect(edit).toContain("a.ts 에 새 오류 1개(원래 있던 오류 1개는 뺐다):");
    expect(edit).toContain("  1:1 [error] 새 오류 (ts 2322)");
    expect(edit).not.toContain("원래 오류 (ts)");
    expect(lsp.calls.slice(0, 2).map((c) => (c.request as { fresh: boolean }).fresh)).toEqual([false, true]);
    // diagnostics 를 경로 없이 부르면 이번 작업에서 바꾼 파일
    expect(lsp.calls[2]?.request).toMatchObject({ paths: ["a.ts"] });
    const tool = events.find((e) => e.type === "tool_call" && e.tool === "diagnostics");
    expect(tool).toMatchObject({ grade: "read", action: "auto" });
  });

  it("새 오류가 없거나 설정을 끄면 붙이지 않는다, 새 파일은 편집 전 조회를 하지 않는다", async () => {
    project = tempProject({ "a.ts": "let a = 1;\n" });
    const lsp = new FakeLsp();
    lsp.diags.set("a.ts", [{ path: "a.ts", status: "ok", diagnostics: [err("원래 오류")] }]);
    const provider = new ScriptedProvider([call("edit_file", { path: "a.ts", old_text: "1", new_text: "2" }), call("write_file", { path: "b.ts", content: "x" }), answer("끝")]);
    const { agent, events } = run(baseSettings, provider, lsp);
    await agent.run("고쳐라");
    expect(resultOf(events, "edit_file")).not.toContain("편집 뒤 진단");
    expect(lsp.calls.filter((c) => (c.request as { paths: string[] }).paths.includes("b.ts")).map((c) => (c.request as { fresh: boolean }).fresh)).toEqual([true]);

    const off = parseSettings(mergeSettings(DEFAULT_SETTINGS, { lsp: { diagnosticsAfterEdit: false } }), "test");
    const lsp2 = new FakeLsp();
    const provider2 = new ScriptedProvider([call("edit_file", { path: "a.ts", old_text: "2", new_text: "3" }), answer("끝")]);
    await run(off, provider2, lsp2).agent.run("고쳐라");
    expect(lsp2.calls).toEqual([]);
  });

  it("편집기 진단이 실패해도 편집은 그대로 성공", async () => {
    project = tempProject({ "a.ts": "let a = 1;\n" });
    const lsp = new FakeLsp();
    lsp.diagnostics = () => Promise.reject(new Error("끊김"));
    const provider = new ScriptedProvider([call("edit_file", { path: "a.ts", old_text: "1", new_text: "2" }), answer("끝")]);
    const { agent, events } = run(baseSettings, provider, lsp);
    await agent.run("고쳐라");
    expect(events.find((e) => e.type === "tool_result" && e.tool === "edit_file")).toMatchObject({ ok: true });
  });
});
