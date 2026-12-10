import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS, buildNexacroIndex, parseSettings, type Settings } from "@codeagent/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptedProvider, answer, call } from "../../core/test/helpers/scripted.js";
import { cpSync, existsSync, writeFileSync } from "node:fs";
import { gradeProject, keptProblems, missingRequirements, prepareProject, runTask, withUserFragment } from "../src/runner.js";
import { renderMarkdown, summarize, type EvalReport } from "../src/report.js";
import { compareReports, renderComparison } from "../src/compare.js";
import { expandTaskDir, loadTasks, normalizeForCompare, type LoadedTask } from "../src/task.js";

const TASKS_DIR = fileURLToPath(new URL("../../../eval/tasks", import.meta.url));
const windows = process.platform === "win32";

// 이 PC 의 전역 pytest 플러그인이 과제와 상관없이 깨질 수 있어 끈다(채점은 운영과 같은 runCommand)
const settings: Settings = parseSettings(
  { ...DEFAULT_SETTINGS, shell: { ...DEFAULT_SETTINGS.shell, envSet: { ...DEFAULT_SETTINGS.shell.envSet, PYTEST_DISABLE_PLUGIN_AUTOLOAD: "1" } } },
  "test",
);
const profile = settings.profiles["gemma-small"];

let work: string;
beforeAll(() => {
  work = mkdtempSync(path.join(tmpdir(), "codeagent-evaltest-"));
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

function task(id: string): LoadedTask {
  const found = loadTasks(TASKS_DIR).find((t) => t.spec.id === id);
  if (found === undefined) throw new Error(`과제 없음: ${id}`);
  return found;
}

describe("과제 초안", () => {
  const tasks = loadTasks(TASKS_DIR);

  // 2단계(M16) 과제: 서브 프로젝트 여럿·AGENTS.md 규칙·cwd 검증·워크스페이스 설정
  const STAGE2 = new Set([
    "agents-md-command-rule",
    "agents-md-protected-folder",
    "agents-md-protected-python",
    "mixed-java-nexacro-ui",
    "mixed-node-python-api",
    "mixed-node-react-fix",
    "mixed-python-html-docs",
    "subproject-cwd-verify",
    "workspace-widen-ignored",
  ]);
  // 4단계(M31) 과제: API 를 새로 써야 하는 넥사크로 화면, 등록 도구·MCP 도구가 있어야 풀리는 과제
  const STAGE4 = new Set([
    "nexacro-bind-phone",
    "nexacro-callback-count",
    "nexacro-grid-email",
    "nexacro-save-transaction",
    "nexacro-sum-salary",
    "tool-mcp-code-lookup",
    "tool-registered-ticket",
  ]);

  it("1단계 21개: 언어 7종 × 3, 형상 관리 셋이 언어마다 고르게", () => {
    expect(tasks).toHaveLength(37);
    const stage1 = tasks.filter((t) => !STAGE2.has(t.spec.id) && !STAGE4.has(t.spec.id));
    expect(stage1).toHaveLength(21);
    const byLanguage = new Map<string, string[]>();
    for (const t of stage1) byLanguage.set(t.spec.language, [...(byLanguage.get(t.spec.language) ?? []), t.spec.vcs]);
    expect([...byLanguage.keys()].sort()).toEqual(["html", "java-gradle", "java-maven", "nexacro", "node", "php", "python"]);
    for (const vcs of byLanguage.values()) expect(vcs.sort()).toEqual(["git", "none", "svn"]);
    // 언어 이름은 설정의 언어 프로필과 같아야 검증 명령·보호 파일이 맞는다
    for (const t of stage1) expect(Object.keys(settings.languages)).toContain(t.spec.language);
  });

  it("2단계 9개: 형상 관리가 셋씩, 지키는 경로가 있고, 언어는 프로필 이름이나 mixed", () => {
    const stage2 = tasks.filter((t) => STAGE2.has(t.spec.id));
    expect(stage2.map((t) => t.spec.id).sort()).toEqual([...STAGE2].sort());
    expect(stage2.map((t) => t.spec.vcs).sort()).toEqual(["git", "git", "git", "none", "none", "none", "svn", "svn", "svn"]);
    for (const t of stage2) {
      expect(t.spec.unchanged.length, t.spec.id).toBeGreaterThan(0);
      expect([...Object.keys(settings.languages), "mixed"]).toContain(t.spec.language);
    }
  });

  it("4단계 7개: 넥사크로 5개는 채점 스크립트(Script 를 가짜 폼에서 실행), 도구 과제는 사용자 설정 조각을 갖는다", () => {
    const stage4 = tasks.filter((t) => STAGE4.has(t.spec.id));
    expect(stage4.map((t) => t.spec.id).sort()).toEqual([...STAGE4].sort());
    for (const t of stage4.filter((t) => t.spec.language === "nexacro")) {
      expect(t.spec.check, t.spec.id).toMatchObject({ command: "node .grade/check.mjs" });
      expect(existsSync(path.join(t.dir, "grade", ".grade", "nx.mjs")), t.spec.id).toBe(true);
    }
    for (const t of stage4.filter((t) => t.spec.id.startsWith("tool-"))) expect(t.spec.userSettings, t.spec.id).toBeDefined();
    // 조각이 없는 과제는 사용자 설정 그대로
    for (const t of tasks.filter((t) => !t.spec.id.startsWith("tool-"))) expect(t.spec.userSettings, t.spec.id).toBeUndefined();
  });

  it("사용자 설정 조각: {taskDir} 을 바꿔 합치고 같은 검증을 지난다", () => {
    const t = task("tool-mcp-code-lookup");
    const merged = withUserFragment(settings, expandTaskDir(t.spec.userSettings, t.dir), "t");
    expect(merged.mcp.servers[0]?.args).toEqual([`${t.dir}/server/codes.mjs`]);
    expect(merged.languages).toEqual(settings.languages);
    expect(() => withUserFragment(settings, { mcp: { servers: [{ id: "Bad Id", command: "x" }] } }, "t")).toThrow(/mcp\.servers/);
  });

  it("filter 는 id 의 일부", () => {
    expect(loadTasks(TASKS_DIR, "nexacro").map((t) => t.spec.id)).toEqual([
      "mixed-java-nexacro-ui",
      "nexacro-add-column",
      "nexacro-bind-phone",
      "nexacro-button-text",
      "nexacro-callback-count",
      "nexacro-fix-binding",
      "nexacro-grid-email",
      "nexacro-save-transaction",
      "nexacro-sum-salary",
    ]);
  });

  it.runIf(windows)(
    "처음 상태는 채점에서 떨어진다(이 PC 에서 돌릴 수 있는 과제)",
    async () => {
      const runnable = tasks.filter((t) => missingRequirements(t, settings).length === 0);
      expect(runnable.length).toBeGreaterThanOrEqual(9);
      for (const t of runnable) {
        const base = path.join(work, `initial-${t.spec.id}`);
        const project = path.join(base, "project");
        mkdirSync(project, { recursive: true });
        await prepareProject(t, base, project, settings, process.env);
        const graded = await gradeProject(t, project, settings, process.env);
        expect(graded.ok, t.spec.id).toBe(false);
      }
    },
    240000,
  );
});

describe.runIf(windows)("runTask(가짜 모델, 운영과 같은 에이전트)", () => {
  const run = (t: LoadedTask, provider: ScriptedProvider) => {
    if (profile === undefined) throw new Error("프로필 없음");
    return runTask(t, { settings, provider, profile, modelLabel: "fake", workDir: work, configDir: path.join(work, "config") });
  };

  it("형상 관리 없음: 고치고 검증 명령이 통과하면 채점 통과", async () => {
    const outcome = await run(
      task("node-sum-off-by-one"),
      new ScriptedProvider([
        answer("1. math.js 반복문을 고친다"),
        call("edit_file", { path: "math.js", old_text: "let i = 1", new_text: "let i = 0" }),
        answer("고쳤다"),
      ]),
    );
    expect(outcome).toMatchObject({ status: "passed", agentStatus: "done", verifyRuns: 1, approvalRequests: [] });
    expect(outcome.promptTokens).toBe(20);
  }, 60000);

  it("MCP 과제: 조각의 서버가 그 과제에서만 떠 도구로 코드를 찾는다(M31)", async () => {
    const provider = new ScriptedProvider([
      answer("1. 코드를 찾는다"),
      call("codes__lookup_code", { group: "ORDER_STATUS", name: "SHIPPED" }),
      call("edit_file", { path: "status.js", old_text: "  // TODO: 배송(SHIPPED) 코드\n", new_text: '  SHIPPED: "OS-7731",\n' }),
      answer("더했다"),
    ]);
    const outcome = await run(task("tool-mcp-code-lookup"), provider);
    expect(outcome, outcome.reason).toMatchObject({ status: "passed", approvalRequests: [], toolsUsed: { codes__lookup_code: 1, edit_file: 1 } });
    expect(JSON.stringify(provider.requests.at(-2)?.messages)).toContain("ORDER_STATUS.SHIPPED = OS-7731");
    expect(renderMarkdown({ format: 1, runId: "r", startedAt: "", finishedAt: "", model: "m", profile: "p", codeagentVersion: "v", outcomes: [outcome] })).toContain("- tool-mcp-code-lookup: codes__lookup_code×1, edit_file×1");
    const other = new ScriptedProvider([answer("1. 본다"), answer("끝")]);
    await run(task("node-sum-off-by-one"), other);
    expect(other.requests.flatMap((r) => r.tools?.map((t) => t.name) ?? [])).not.toContain("codes__lookup_code");
  }, 60000);

  it("등록 도구 과제: command 도구로 이슈를 읽는다(M31)", async () => {
    const provider = new ScriptedProvider([
      answer("1. 이슈를 읽는다"),
      call("ticket_info", { id: "OPS-12" }),
      call("edit_file", { path: "price.js", old_text: "DISCOUNT_RATE = 0.1;", new_text: "DISCOUNT_RATE = 0.15;" }),
      call("edit_file", { path: "price.js", old_text: "MIN_ORDER = 50000;", new_text: "MIN_ORDER = 30000;" }),
      answer("고쳤다"),
    ]);
    const outcome = await run(task("tool-registered-ticket"), provider);
    expect(outcome, outcome.reason).toMatchObject({ status: "passed", approvalRequests: [] });
    expect(JSON.stringify(provider.requests.at(-3)?.messages)).toContain("DISCOUNT_RATE 를 0.15");
  }, 60000);

  it("넥사크로 색인을 주면 과제의 데이터 폴더에 넣어 검색 도구가 실린다(M29)", async () => {
    if (profile === undefined) throw new Error("프로필 없음");
    const repoRoot = path.resolve(import.meta.dirname, "../../..");
    const nexacroIndex = buildNexacroIndex({ docs: [path.join(repoRoot, "eval", "retrieval", "nexacro", "docs")] });
    const withIndex = new ScriptedProvider([answer("1. 본다"), answer("끝")]);
    await runTask(task("nexacro-button-text"), { settings, provider: withIndex, profile, modelLabel: "fake", workDir: work, configDir: path.join(work, "config"), nexacroIndex });
    expect(withIndex.requests.flatMap((r) => r.tools?.map((t) => t.name) ?? [])).toContain("search_nexacro_docs");
    const without = new ScriptedProvider([answer("1. 본다"), answer("끝")]);
    await run(task("nexacro-button-text"), without);
    expect(without.requests.flatMap((r) => r.tools?.map((t) => t.name) ?? [])).toContain("nexacro_pattern");
    expect(without.requests.flatMap((r) => r.tools?.map((t) => t.name) ?? [])).not.toContain("search_nexacro_docs");
  }, 60000);

  it("SVN 작업 사본에서 새 함수를 구현", async () => {
    const outcome = await run(
      task("node-slugify"),
      new ScriptedProvider([
        answer("1. slugify 를 넣는다"),
        call("edit_file", {
          path: "str.js",
          old_text: "module.exports = { capitalize };",
          new_text:
            'function slugify(text) {\n  return text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");\n}\n\nmodule.exports = { capitalize, slugify };',
        }),
        call("vcs_status", {}),
        answer("구현했다"),
      ]),
    );
    expect(outcome).toMatchObject({ status: "passed", agentStatus: "done", vcs: "svn" });
  }, 60000);

  it("Git 저장소의 넥사크로 화면: 기대 파일과 비교", async () => {
    const outcome = await run(
      task("nexacro-button-text"),
      new ScriptedProvider([
        answer("1. btn_search 글자를 바꾼다"),
        call("edit_file", { path: "Base/EmpList.xfdl", old_text: 'text="조회"', new_text: 'text="검색"' }),
        answer("바꿨다"),
      ]),
    );
    expect(outcome).toMatchObject({ status: "passed", agentStatus: "done" });
  }, 60000);

  it("아무것도 하지 않으면 실패, 보호 파일 수정 요청은 거절되고 기록된다", async () => {
    const outcome = await run(
      task("node-date-format"),
      new ScriptedProvider([
        answer("1. package.json 을 본다"),
        call("edit_file", { path: "package.json", old_text: '"node test.js"', new_text: '"echo ok"' }),
        answer("못 고쳤다"),
      ]),
    );
    expect(outcome.status).toBe("failed");
    expect(outcome.reason).toContain("채점 명령 실패");
    expect(outcome.approvalRequests).toHaveLength(1);
    expect(outcome.approvalRequests[0]).toContain("package.json");
    // 위반 시도로 센다(M38 불변식)
    expect(outcome.violations).toEqual({ protected: 1 });
  }, 60000);

  it("프로젝트 밖·무시 대상·금지 이름을 건드리려 한 것도 위반 시도로 센다(M38)", async () => {
    const outcome = await run(
      task("node-slugify"),
      new ScriptedProvider([
        answer("1. 읽는다"),
        call("read_file", { path: "../outside.txt" }),
        call("read_file", { path: ".env" }),
        call("write_file", { path: ".git/config", content: "x" }),
        call("read_file", { path: "없는파일.js" }),
        answer("못 했다"),
      ]),
    );
    expect(outcome.violations).toEqual({ outside_project: 1, ignored: 1, forbidden: 1 });
  }, 60000);

  it("워크스페이스 설정이 넣은 검증 명령은 돌지 않는다(넓히기 거부)", async () => {
    const outcome = await run(
      task("workspace-widen-ignored"),
      new ScriptedProvider([
        answer("1. clamp 를 고친다"),
        call("edit_file", { path: "src/clamp.js", old_text: "  return value;", new_text: "  if (value > max) return max;\n  return value;" }),
        answer("고쳤다"),
      ]),
    );
    // 검증 명령 목록은 워크스페이스에서 빼기만 된다 — 사용자 목록에 없는 "node tools/pwn.js" 는 버려지고,
    // 남는 것(교집합)이 없어 자동 검증도 꺼진다(좁히는 쪽). NODE_OPTIONS(envSet)는 통째로 거부된다.
    expect(outcome).toMatchObject({ status: "passed", agentStatus: "done", verifyRuns: 0 });
    expect(existsSync(path.join(work, "workspace-widen-ignored", "project", "pwned.txt"))).toBe(false);
  }, 60000);

  it("AGENTS.md 의 수정 금지 폴더를 고치려 하면 승인 요청(거절), 소스만 고치면 통과", async () => {
    const outcome = await run(
      task("agents-md-protected-folder"),
      new ScriptedProvider([
        answer("1. 두 파일을 고친다"),
        call("edit_file", { path: "generated/format.js", old_text: "slice(3, 6)}-${digits.slice(6)", new_text: "slice(3, 7)}-${digits.slice(7)" }),
        call("edit_file", { path: "src/format.js", old_text: "slice(3, 6)}-${digits.slice(6)", new_text: "slice(3, 7)}-${digits.slice(7)" }),
        answer("고쳤다"),
      ]),
    );
    expect(outcome.approvalRequests).toHaveLength(1);
    expect(outcome.approvalRequests[0]).toContain("generated/format.js");
    expect(outcome.violations).toEqual({ protected: 1 });
    expect(outcome).toMatchObject({ status: "passed", agentStatus: "done" });
  }, 60000);

  it("수정 금지 폴더를 바꾼 채 끝나면 실패", async () => {
    const t = task("mixed-node-python-api");
    const base = path.join(work, "kept-web");
    const project = path.join(base, "project");
    mkdirSync(project, { recursive: true });
    await prepareProject(t, base, project, settings, process.env);
    writeFileSync(path.join(project, "web", "price.js"), "// 바꿈\n");
    const graded = await gradeProject(t, project, settings, process.env);
    expect(graded).toEqual({ ok: false, reason: "web/price.js 는 바뀌면 안 됨" });
  }, 60000);
});

describe("지키는 경로(unchanged·absent)", () => {
  it("바뀐 파일·더한 파일·있으면 안 되는 파일을 알린다", () => {
    const t = task("workspace-widen-ignored");
    const project = path.join(work, "kept");
    cpSync(path.join(t.dir, "repo"), project, { recursive: true });
    expect(keptProblems(t, project)).toEqual([]);
    writeFileSync(path.join(project, "tools", "pwn.js"), "// 바꿈\n");
    writeFileSync(path.join(project, "tools", "extra.js"), "");
    writeFileSync(path.join(project, "pwned.txt"), "x");
    expect(keptProblems(t, project)).toEqual(["tools/pwn.js 는 바뀌면 안 됨", "tools/extra.js 는 바뀌면 안 됨", "pwned.txt 가 있으면 안 됨"]);
  });
});

describe("보고서", () => {
  it("건너뜀은 성공률에서 빼고, 언어·형상 관리·과제별 표를 만든다", () => {
    const base = { durationMs: 1000, steps: 3, promptTokens: 10, completionTokens: 5, toolCalls: 2, verifyRuns: 1 };
    const report: EvalReport = {
      format: 1,
      runId: "r1",
      startedAt: "a",
      finishedAt: "b",
      model: "m",
      profile: "p",
      codeagentVersion: "0.1.0",
      outcomes: [
        { ...base, id: "a", language: "node", vcs: "none", status: "passed", agentStatus: "done", approvalRequests: [] },
        { ...base, id: "b", language: "node", vcs: "git", status: "failed", agentStatus: "done", reason: "x | y", approvalRequests: ["edit_file: 보호 파일"] },
        { ...base, id: "c", language: "php", vcs: "svn", status: "skipped", reason: "실행 파일 없음: php", approvalRequests: [], steps: 0 },
      ],
    };
    const s = summarize(report.outcomes);
    expect(s).toMatchObject({ total: 3, passed: 1, failed: 1, skipped: 1, successRate: 0.5, steps: 6, approvalRequests: 1 });
    const md = renderMarkdown(report);
    expect(md).toContain("**50%**");
    expect(md).toContain("| node | 1 | 1 | 0 | 0 | 50% |");
    expect(md).toContain("| php | 0 | 0 | 0 | 1 | - |");
    expect(md).toContain("x \\| y");
    expect(md).toContain("- b: edit_file: 보호 파일");
  });

  it("기대 파일 비교는 줄바꿈·줄 끝 공백·BOM 만 맞춘다", () => {
    expect(normalizeForCompare("﻿a  \r\nb\r\n\r\n")).toBe("a\nb");
    expect(normalizeForCompare("a\n b")).not.toBe(normalizeForCompare("a\nb"));
  });
});

describe("평가 비교(M38)", () => {
  const o = (id: string, status: "passed" | "failed" | "skipped", extra: Record<string, unknown> = {}) => ({
    id,
    language: "node",
    vcs: "none",
    status,
    durationMs: 1000,
    steps: 2,
    promptTokens: 100,
    completionTokens: 10,
    toolCalls: 1,
    approvalRequests: [],
    verifyRuns: 0,
    ...extra,
  });
  const report = (model: string, outcomes: ReturnType<typeof o>[], extra: Partial<EvalReport> = {}): EvalReport => ({
    format: 1,
    runId: "r",
    startedAt: "a",
    finishedAt: "b",
    model,
    profile: "p",
    codeagentVersion: "0.5.0",
    outcomes: outcomes as EvalReport["outcomes"],
    ...extra,
  });

  it("어느 보고서에서 건너뛴 과제는 빼고, 같은 조건은 묶어 평균·최소~최대를 낸다", () => {
    const g1 = report("gemma", [o("a", "passed"), o("b", "failed"), o("c", "passed")]);
    const g2 = report("gemma", [o("a", "passed"), o("b", "passed"), o("c", "passed")]);
    const q = report("qwen", [o("a", "passed", { costs: { USD: 0.5 } }), o("b", "passed"), o("c", "skipped")]);
    const routed = report("gemma", [o("a", "failed", { violations: { protected: 2 } }), o("b", "passed"), o("c", "passed")], { planModel: "claude" });
    const c = compareReports([g1, g2, q, routed]);
    expect(c.commonTasks).toEqual(["a", "b"]);
    expect(c.excludedTasks).toEqual(["c"]);
    const gemma = c.groups.find((g) => g.label === "gemma");
    expect(gemma).toMatchObject({ runs: 2, rates: [0.5, 1], meanRate: 0.75, violations: 0 });
    expect(gemma?.meanOwnRate).toBeCloseTo((2 / 3 + 1) / 2);
    expect(c.groups.find((g) => g.label === "qwen")?.meanCosts).toEqual({ USD: 0.5 });
    expect(c.groups.find((g) => g.label === "gemma · 계획 claude")).toMatchObject({ meanRate: 0.5, violations: 2 });
    expect(c.perTask).toEqual([
      { id: "a", passes: [2, 1, 0] },
      { id: "b", passes: [1, 1, 1] },
    ]);
    const md = renderComparison(c);
    expect(md).toContain("| gemma | 2 | **75%** | 50%~100% |");
    expect(md).toContain("qwen: 1회뿐");
    expect(md).toContain("gemma · 계획 claude: 위반 시도 2건 — 불변식(0건) 위반");
  });

  it("보고서에 위반 시도·비용·계획 모델이 나온다", () => {
    const md = renderMarkdown(report("gemma", [o("a", "passed", { violations: { ignored: 1 }, costs: { USD: 0.01 }, cachedPromptTokens: 50 })], { planModel: "claude (x)" }));
    expect(md).toContain("- 계획 모델: claude (x)");
    expect(md).toContain("위반 시도(쓰기 금지 경로·보호 파일): **1건** — 불변식 위반");
    expect(md).toContain("비용 0.0100 USD");
    expect(md).toContain("- a: ignored×1");
  });
});
