import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS, parseSettings, type Settings } from "@codeagent/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ScriptedProvider, answer, call } from "../../core/test/helpers/scripted.js";
import { gradeProject, missingRequirements, prepareProject, runTask } from "../src/runner.js";
import { renderMarkdown, summarize, type EvalReport } from "../src/report.js";
import { loadTasks, normalizeForCompare, type LoadedTask } from "../src/task.js";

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

  it("21개가 모두 형식에 맞고, 언어 7종 × 3, 형상 관리 셋이 언어마다 고르게", () => {
    expect(tasks).toHaveLength(21);
    const byLanguage = new Map<string, string[]>();
    for (const t of tasks) byLanguage.set(t.spec.language, [...(byLanguage.get(t.spec.language) ?? []), t.spec.vcs]);
    expect([...byLanguage.keys()].sort()).toEqual(["html", "java-gradle", "java-maven", "nexacro", "node", "php", "python"]);
    for (const vcs of byLanguage.values()) expect(vcs.sort()).toEqual(["git", "none", "svn"]);
    // 언어 이름은 설정의 언어 프로필과 같아야 검증 명령·보호 파일이 맞는다
    for (const t of tasks) expect(Object.keys(settings.languages)).toContain(t.spec.language);
  });

  it("filter 는 id 의 일부", () => {
    expect(loadTasks(TASKS_DIR, "nexacro").map((t) => t.spec.id)).toEqual([
      "nexacro-add-column",
      "nexacro-button-text",
      "nexacro-fix-binding",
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
  }, 60000);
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
