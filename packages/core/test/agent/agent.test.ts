import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Agent, type AgentOptions } from "../../src/agent/agent.js";
import { compactMessages, estimateTokens } from "../../src/agent/context.js";
import type { TaskEvent } from "../../src/agent/events.js";
import { maskSecrets } from "../../src/agent/log.js";
import {
  asksToProceed,
  projectContext,
  SYSTEM_PROMPT,
} from "../../src/agent/prompt.js";
import { detectLanguages } from "../../src/project/subprojects.js";
import { parseSettings } from "../../src/config/load.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import type { Settings } from "../../src/config/schema.js";
import type { ApprovalAnswer, ApprovalRequest } from "../../src/policy/gate.js";
import type {
  ChatMessage,
  ChatResponse,
  ModelProvider,
} from "../../src/model/types.js";
import { tempProject, type TempProject } from "../helpers/project.js";
import { ScriptedProvider, answer, call } from "../helpers/scripted.js";
import { ModelError } from "../../src/model/errors.js";

const windows = process.platform === "win32";

const settings: Settings = parseSettings(
  {
    ...DEFAULT_SETTINGS,
    languages: {
      test: {
        detect: ["marker.verify"],
        verifyCommands: ["Get-Item ok.txt"],
        protectedFiles: ["build.cfg"],
      },
    },
  },
  "test",
);

let home: TempProject;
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

let project: TempProject | undefined;
afterEach(() => {
  project?.cleanup();
  project = undefined;
});

function agent(provider: ModelProvider, extra: Partial<AgentOptions> = {}) {
  const events: TaskEvent[] = [];
  const requests: ApprovalRequest[] = [];
  const profile = settings.profiles["gemma-small"];
  if (profile === undefined) throw new Error("프로필 없음");
  const a = new Agent({
    projectRoot: project?.root ?? "",
    settings,
    provider,
    profile,
    modelLabel: "fake",
    mode: "auto",
    approver: (request: ApprovalRequest): Promise<ApprovalAnswer> => {
      requests.push(request);
      return Promise.resolve({ approved: true });
    },
    dirs: {
      configDir: path.join(home.base, "config"),
      dataDir: path.join(home.base, "data"),
    },
    onEvent: (e) => events.push(e),
    ...extra,
  });
  return { a, events, requests };
}

describe.runIf(windows)("에이전트 루프(가짜 모델)", () => {
  it("계획 → 수정 → 완료 선언 → 검증 실패 → 고침 → 검증 통과", async () => {
    project = tempProject({ "a.txt": "hello\n", "marker.verify": "" });
    const provider = new ScriptedProvider([
      answer("1. a.txt 를 고친다\n2. 확인한다"),
      call("edit_file", { path: "a.txt", old_text: "hello", new_text: "hi" }),
      answer("a.txt 를 고쳤다"),
      call("write_file", { path: "ok.txt", content: "ok" }),
      answer("ok.txt 도 만들었다"),
    ]);
    const { a, events } = agent(provider);
    const result = await a.run("a.txt 의 hello 를 hi 로 바꿔라");

    expect(result).toMatchObject({
      status: "done",
      summary: "ok.txt 도 만들었다",
      changedFiles: ["a.txt", "ok.txt"],
    });
    expect(readFileSync(path.join(project.root, "a.txt"), "utf8")).toBe("hi\n");
    // 계획 호출은 도구 없이, 실행 호출은 도구와 함께
    expect(provider.requests[0]?.tools).toBeUndefined();
    expect(provider.requests[1]?.tools?.map((t) => t.name)).toContain(
      "edit_file",
    );
    // 프리픽스: 고정 시스템 프롬프트 → 프로젝트 정보
    expect(provider.requests[1]?.messages[0]).toEqual({
      role: "system",
      content: SYSTEM_PROMPT,
    });
    expect(provider.requests[1]?.messages[1]?.content).toContain(
      "Get-Item ok.txt",
    );
    // 검증 실패 로그가 다음 입력으로 들어간다
    const afterFail = provider.requests[3]?.messages.at(-1);
    expect(afterFail?.role).toBe("user");
    expect(afterFail?.content).toContain("검증 명령이 실패했다");
    const verify = events.filter((e) => e.type === "verify");
    expect(verify.map((e) => e.type === "verify" && e.ok)).toEqual([
      false,
      true,
    ]);
    // 체크포인트: 작업 시작 + 수정·검증 앞
    const checkpoints = events.filter((e) => e.type === "checkpoint");
    expect(checkpoints[0]).toMatchObject({
      label: expect.stringContaining("작업 시작"),
    });
    expect(result.startCheckpoint).toBeDefined();
    // 자동 모드에서 일반 수정은 report, 검증 명령은 auto
    const actions = events.flatMap((e) =>
      e.type === "tool_call" ? [`${e.tool}:${e.action}`] : [],
    );
    expect(actions).toEqual([
      "edit_file:report",
      "run_command:auto",
      "write_file:report",
      "run_command:auto",
    ]);
    // 로그 파일(JSONL)에 스트림 조각은 남기지 않는다
    const lines = readFileSync(result.logFile, "utf8").trim().split("\n");
    expect(lines.every((l) => !l.includes('"model_delta"'))).toBe(true);
    expect(lines.at(-1)).toContain('"task_finished"');
  }, 60000);

  it("검증 실패 뒤 고치지 않고 끝내거나 재시도를 다 쓰면 verify_failed", async () => {
    project = tempProject({ "a.txt": "hello\n", "marker.verify": "" });
    const giveUp = new ScriptedProvider([
      call("edit_file", { path: "a.txt", old_text: "hello", new_text: "hi" }),
      answer("고쳤다"),
      answer("환경 문제라 더 할 수 없다"),
    ]);
    const first = await agent(giveUp, { plan: false }).a.run("고쳐라");
    expect(first.status).toBe("verify_failed");
    expect(first.summary).toContain("Get-Item ok.txt");

    const exhausted = new ScriptedProvider([
      call("edit_file", { path: "a.txt", old_text: "hi", new_text: "hey" }),
      answer("고쳤다"),
      call("edit_file", { path: "a.txt", old_text: "hey", new_text: "yo" }),
      answer("다시 고쳤다"),
    ]);
    const second = await agent(exhausted, {
      plan: false,
      verifyRetries: 1,
    }).a.run("고쳐라");
    expect(second.status).toBe("verify_failed");
    expect(second.summary).toContain("2번 시도");

    // 횟수는 모델 프로필의 verifyRetries(설정, PRD 7.1)
    const noRetry = new ScriptedProvider([
      call("edit_file", { path: "a.txt", old_text: "yo", new_text: "ya" }),
      answer("고쳤다"),
    ]);
    const base = settings.profiles["gemma-small"];
    if (base === undefined) throw new Error("프로필 없음");
    const third = await agent(noRetry, {
      plan: false,
      profile: { ...base, verifyRetries: 0 },
    }).a.run("고쳐라");
    expect(third.status).toBe("verify_failed");
    expect(third.summary).toContain("1번 시도");
  }, 60000);

  it("자동 검증은 바뀐 파일이 속한 서브 프로젝트에서만, 그 폴더를 cwd 로 돈다", async () => {
    project = tempProject({
      "a/marker.verify": "",
      "a/ok.txt": "ok",
      "a/x.txt": "x\n",
      "b/marker.verify": "",
      "b/y.txt": "y\n",
      "notes.txt": "n\n",
    });
    const provider = new ScriptedProvider([
      call("edit_file", { path: "a/x.txt", old_text: "x", new_text: "xx" }),
      call("edit_file", { path: "notes.txt", old_text: "n", new_text: "nn" }),
      call("edit_file", { path: "b/y.txt", old_text: "y", new_text: "yy" }),
      answer("a·b 를 고쳤다"),
      call("write_file", { path: "b/ok.txt", content: "ok" }),
      answer("b 에 ok.txt 를 만들었다"),
    ]);
    const { a, events } = agent(provider, { plan: false });
    const result = await a.run("고쳐라");

    expect(result.status).toBe("done");
    const started = events.find((e) => e.type === "task_started");
    expect(
      started?.type === "task_started" &&
        started.subprojects.map((sp) => sp.path),
    ).toEqual(["a", "b"]);
    const verify = events.flatMap((e) =>
      e.type === "verify" ? [`${e.cwd}:${String(e.ok)}`] : [],
    );
    // a·b(b 실패) → 실패한 b 만 다시(성공). notes.txt 는 어느 서브 프로젝트에도 속하지 않아 검증이 없다
    expect(verify).toEqual(["a:true", "b:false", "b:true"]);
    expect(provider.requests[0]?.messages[1]?.content).toContain(
      "| a | test | Get-Item ok.txt | - |",
    );
    // 검증 명령 호출은 cwd 를 넣어 판정되고 자동 실행된다
    const verifyCalls = events.flatMap((e) =>
      e.type === "tool_call" && e.callId.startsWith("verify") ? [e.action] : [],
    );
    expect(verifyCalls).toEqual(["auto", "auto", "auto"]);
  }, 60000);

  it("마커 파일을 새로 만들면 서브 프로젝트를 다시 찾는다", async () => {
    project = tempProject({ "a.txt": "a\n" });
    const provider = new ScriptedProvider([
      call("write_file", { path: "c/marker.verify", content: "" }),
      call("write_file", { path: "c/ok.txt", content: "ok" }),
      answer("c 를 만들었다"),
    ]);
    const { a, events } = agent(provider, { plan: false });
    const result = await a.run("c 를 만들어라");
    expect(result.status).toBe("done");
    const changedEvents = events.filter(
      (e) => e.type === "subprojects_changed",
    );
    expect(changedEvents).toHaveLength(1);
    expect(events.flatMap((e) => (e.type === "verify" ? [e.cwd] : []))).toEqual(
      ["c"],
    );
  }, 60000);

  it("승인 모드에서 거절하면 파일을 바꾸지 않고 이유를 모델에게 전한다", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const provider = new ScriptedProvider([
      call("edit_file", { path: "a.txt", old_text: "hello", new_text: "bye" }),
      answer("알겠다, 바꾸지 않았다"),
    ]);
    const { a, events, requests } = agent(provider, {
      mode: "approve",
      plan: false,
      approver: (request) => {
        requests.push(request);
        return Promise.resolve({
          approved: false,
          feedback: "a.txt 는 건드리지 마",
        });
      },
    });
    const result = await a.run("a.txt 를 고쳐라");
    expect(result.status).toBe("done");
    expect(readFileSync(path.join(project.root, "a.txt"), "utf8")).toBe(
      "hello\n",
    );
    expect(requests[0]?.preview).toContain("+bye");
    const toolMessage = provider.requests[1]?.messages.find(
      (m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool",
    );
    expect(toolMessage?.content).toContain("a.txt 는 건드리지 마");
    expect(events.some((e) => e.type === "tool_denied")).toBe(true);
  }, 60000);

  it("실행해도 실패할 호출은 승인을 묻지 않고 돌려준다(금지 경로는 위반 시도로 센다)", async () => {
    project = tempProject({
      "a.txt": "hello\n",
      ".git/config": "[core]\n",
      ".vscode/settings.json": "{}\n",
    });
    const provider = new ScriptedProvider([
      call("edit_file", {
        path: ".git/config",
        old_text: "core",
        new_text: "x",
      }),
      call("edit_file", {
        path: ".vscode/settings.json",
        old_text: "{}",
        new_text: '{"codeagent":{}}',
      }),
      call("edit_file", { path: "a.txt", old_text: "없는 글", new_text: "x" }),
      answer("못 했다"),
    ]);
    const { a, events, requests } = agent(provider, {
      mode: "approve",
      plan: false,
    });
    await a.run("고쳐라");
    expect(requests).toHaveLength(0);
    expect(
      events.flatMap((e) => (e.type === "policy_violation" ? [e.kind] : [])),
    ).toEqual(["forbidden", "forbidden"]);
    expect(
      readFileSync(path.join(project.root, ".vscode/settings.json"), "utf8"),
    ).toBe("{}\n");
  }, 60000);

  it("자동 모드에서도 보호 파일 수정은 승인을 묻는다", async () => {
    project = tempProject({ "build.cfg": "x=1\n" });
    const provider = new ScriptedProvider([
      call("edit_file", {
        path: "build.cfg",
        old_text: "x=1",
        new_text: "x=2",
      }),
      answer("끝"),
    ]);
    const { a, requests } = agent(provider, { plan: false });
    await a.run("설정을 바꿔라");
    expect(requests.map((r) => r.grade)).toEqual(["write_protected"]);
  }, 60000);

  it("읽기 전용(신뢰하지 않은 폴더): 읽기는 되고, 쓰기는 묻지 않고 막는다", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const provider = new ScriptedProvider([
      call("read_file", { path: "a.txt" }),
      call("edit_file", { path: "a.txt", old_text: "hello", new_text: "hi" }),
      answer("읽기만 했다"),
    ]);
    const { a, events, requests } = agent(provider, {
      plan: false,
      readOnly: true,
    });
    const result = await a.run("a.txt 를 고쳐라");
    expect(result.status).toBe("done");
    expect(readFileSync(path.join(project.root, "a.txt"), "utf8")).toBe(
      "hello\n",
    );
    expect(requests).toEqual([]);
    expect(events.find((e) => e.type === "task_started")).toMatchObject({
      readOnly: true,
    });
    expect(events.filter((e) => e.type === "tool_denied")).toEqual([
      expect.objectContaining({ tool: "edit_file", by: "policy" }),
    ]);
    expect(provider.requests[0]?.messages[1]?.content).toContain("읽기 전용");
    expect(provider.requests[2]?.messages.at(-1)?.content).toContain(
      "정책이 이 도구 호출을 막았다",
    );
  }, 60000);

  it("실행 중 설정이 바뀌면 다음 도구 호출부터, 승인 대기 중인 호출은 새 정책으로", async () => {
    project = tempProject({ "a.txt": "hello\n", "b.txt": "b\n" });
    const changed: Settings = {
      ...settings,
      policy: {
        ...settings.policy,
        protectedFiles: [...settings.policy.protectedFiles, "a.txt"],
      },
    };
    const holder: { agent?: Agent } = {};
    const provider = new ScriptedProvider([
      (request) => {
        holder.agent?.updateSettings(changed, {
          applied: ["policy.protectedFiles"],
        });
        return call("edit_file", {
          path: "a.txt",
          old_text: "hello",
          new_text: "hi",
        })(request);
      },
      call("edit_file", { path: "b.txt", old_text: "b", new_text: "c" }),
      answer("끝"),
    ]);
    const { a, events } = agent(provider, {
      plan: false,
      verify: false,
      // b.txt 승인을 기다리는 동안 읽기 전용으로 바뀌면 묻던 것을 거두고 막는다
      approver: (request: ApprovalRequest) => {
        if (request.paths?.includes("a.txt") === true)
          return Promise.resolve({ approved: true });
        holder.agent?.gate.setReadOnly(true);
        return new Promise<ApprovalAnswer>(() => undefined);
      },
      mode: "approve",
    });
    holder.agent = a;
    await a.run("고쳐라");
    expect(events.some((e) => e.type === "config_changed")).toBe(true);
    const calls = events.flatMap((e) =>
      e.type === "tool_call"
        ? [`${String((e.input as { path: string }).path)}:${e.grade}`]
        : [],
    );
    expect(calls).toEqual(["a.txt:write_protected", "b.txt:write"]);
    expect(
      events
        .filter(
          (e) => e.type === "policy" && e.event.type === "approval_resolved",
        )
        .map((e) => e.type === "policy" && e.event),
    ).toEqual([
      expect.objectContaining({ approved: true, by: "user" }),
      expect.objectContaining({ approved: false, by: "policy" }),
    ]);
    expect(readFileSync(path.join(project.root, "b.txt"), "utf8")).toBe("b\n");
  }, 60000);

  it("중지하면 cancelled 로 끝나고 되돌릴 체크포인트를 알려 준다", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const controller = new AbortController();
    const provider = new ScriptedProvider([
      (_req, signal) =>
        new Promise<ChatResponse>((_resolve, reject) => {
          signal?.addEventListener("abort", () => reject(new Error("aborted")));
          controller.abort();
        }),
    ]);
    const { a } = agent(provider, { plan: false });
    const result = await a.run("오래 걸리는 일", controller.signal);
    expect(result.status).toBe("cancelled");
    expect(result.startCheckpoint).toBeDefined();
  }, 60000);

  it("최대 단계 수에서 멈춘다", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const provider = new ScriptedProvider(
      [1, 2, 3].map(() => call("read_file", { path: "a.txt" })),
    );
    const { a } = agent(provider, { plan: false, maxSteps: 3 });
    const result = await a.run("읽기만 반복");
    expect(result).toMatchObject({ status: "max_steps", steps: 3 });
  }, 60000);

  it("같은 호출이 같은 입력으로 거듭 실패하면 경고 → 실행하지 않음 → 단계를 다 쓰기 전에 멈춘다", async () => {
    project = tempProject({
      "game.ps1":
        "# 9. 루프\nfunction Start-Game {\n    while ($true) { Step }\n}\n",
    });
    // 기억한 옛 내용(파일에 없는 old_text)으로 같은 편집을 되풀이하는 작은 모델
    const stale = call("edit_file", {
      path: "game.ps1",
      old_text: "# 9. 루프\nfunction Start-Game {\n    Write-Host 미구현\n}",
      new_text: "x",
    });
    const provider = new ScriptedProvider(
      Array.from({ length: 10 }, () => stale),
    );
    const { a, events } = agent(provider, { plan: false, maxSteps: 30 });
    const result = await a.run("게임 고치기");
    expect(result.status).toBe("failed");
    expect(result.summary).toContain(
      "같은 호출(edit_file)이 같은 입력으로 5번 실패해 멈췄습니다",
    );
    expect(result.steps).toBe(6);
    // 첫 실패부터 지금 파일의 가까운 곳을 보여 준다
    const toolMessages =
      provider.requests
        .at(-1)
        ?.messages.filter((m) => m.role === "tool")
        .map((m) => m.content) ?? [];
    expect(toolMessages[0]).toContain("처음 2줄은 1번째 줄부터 같지만");
    expect(toolMessages[1]).toContain("2번째 실패했다");
    expect(toolMessages[2]).toContain("이 호출은 실행하지 않았다");
    // 실행하지 않은 호출은 도구 호출 이벤트가 없다(2번만 실제로 시도)
    expect(events.filter((e) => e.type === "tool_call")).toHaveLength(2);
  }, 60000);

  it("파일이 바뀌면 같은 호출의 실패 수를 비운다(고친 뒤 다시 실행은 정상)", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const missing = call("edit_file", {
      path: "a.txt",
      old_text: "bye",
      new_text: "x",
    });
    const provider = new ScriptedProvider([
      missing,
      missing,
      call("edit_file", { path: "a.txt", old_text: "hello", new_text: "bye" }),
      missing,
      answer("끝"),
    ]);
    const { a } = agent(provider, { plan: false, verify: false });
    const result = await a.run("고치기");
    expect(result.status).toBe("done");
    expect(readFileSync(path.join(project.root, "a.txt"), "utf8")).toBe("x\n");
  }, 60000);

  it("빈 폴더면 프로젝트 정보에 알리고, 아무것도 안 바꾼 채 '진행할까요?' 로 끝내면 한 번은 진행하라고 돌려보낸다", async () => {
    project = tempProject({});
    const provider = new ScriptedProvider([
      answer("새 계획:\n1. index.html 만들기\n\n이 계획으로 진행해도 될까요?"),
      call("write_file", { path: "index.html", content: "<p>ok</p>\n" }),
      answer("index.html 을 만들었다"),
    ]);
    const { a, events } = agent(provider, { plan: false });
    const result = await a.run("게임 만들어줘");
    expect(result.status).toBe("done");
    expect(existsSync(path.join(project.root, "index.html"))).toBe(true);
    // 검증 명령이 없는 폴더 — 실행해 보지 않았다고 알린다
    expect(result.summary).toContain("자동 검증 없음");
    const first =
      provider.requests[0]?.messages.map((m) => m.content).join("\n") ?? "";
    expect(first).toContain("폴더가 비어 있다");
    expect(
      events.some(
        (e) =>
          e.type === "notice" && e.message.includes("진행하라고 돌려보냈다"),
      ),
    ).toBe(true);
  }, 60000);

  it("두 번째로 물으면 사용자에게 넘긴다(한 번만 돌려보낸다)", async () => {
    project = tempProject({ "a.txt": "x\n" });
    const ask = answer("a.txt 를 고쳐 드릴까요?");
    const provider = new ScriptedProvider([ask, ask]);
    const { a } = agent(provider, { plan: false, verify: false });
    const result = await a.run("a.txt 정리");
    expect(result).toMatchObject({ status: "done", steps: 2 });
    expect(
      provider.requests[0]?.messages.map((m) => m.content).join("\n"),
    ).not.toContain("폴더가 비어 있다");
  }, 60000);

  describe("진행 여부를 묻는 답(asksToProceed)", () => {
    it.each([
      ["이 계획으로 진행해도 될까요?", true],
      ["Python 으로 만들까요? 아니면 HTML 로 시작할까요?", true],
      ["a.txt 를 고쳐 드릴까요?", true],
      ["이대로 괜찮을까요?", true],
      ["hello 를 hi 로 바꿨습니다.", false],
      ["이 함수는 무엇을 하나요? 입력을 정렬해 돌려줍니다.", false],
      ["바꿨습니다. 테스트도 돌려 볼까요", false],
    ])("%s → %s", (text, expected) => {
      expect(asksToProceed(text)).toBe(expected);
    });

    it("projectContext 는 읽기 전용이면 빈 폴더 안내를 넣지 않는다", () => {
      expect(
        projectContext({
          root: "D:/x",
          vcs: "없음",
          subprojects: [],
          empty: true,
        }),
      ).toContain("폴더가 비어 있다");
      expect(
        projectContext({
          root: "D:/x",
          vcs: "없음",
          subprojects: [],
          empty: true,
          readOnly: true,
        }),
      ).not.toContain("폴더가 비어 있다");
    });
  });

  it("사용자 동시 편집(M23): 편집기에서 고치는 중이면 보류하고 묻는다 — 취소하면 쓰지 않고 이유를 모델에게", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const provider = new ScriptedProvider([
      call("edit_file", { path: "a.txt", old_text: "hello", new_text: "bye" }),
      answer("a.txt 는 사용자가 고치는 중이라 두었다"),
    ]);
    const asked: { taskId: string; paths: string[] }[] = [];
    const { a, events } = agent(provider, {
      plan: false,
      beforeWrite: (request) => {
        asked.push(request);
        return Promise.resolve({
          proceed: false,
          reason:
            "사용자가 편집기에서 고치는 중인 파일이라 에이전트 수정을 취소했습니다: a.txt.",
        });
      },
    });
    const result = await a.run("a.txt 를 고쳐라");
    expect(result.status).toBe("done");
    expect(asked[0]?.paths).toEqual(["a.txt"]);
    expect(readFileSync(path.join(project.root, "a.txt"), "utf8")).toBe(
      "hello\n",
    );
    const toolMessage = provider.requests[1]?.messages.find(
      (m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool",
    );
    expect(toolMessage?.content).toContain("고치는 중");
    expect(
      events.some((e) => e.type === "tool_denied" && e.by === "user"),
    ).toBe(true);
    // 체크포인트도 만들지 않는다(쓰기 전 확인이 먼저)
    expect(
      events.some(
        (e) => e.type === "checkpoint" && e.label.includes("edit_file"),
      ),
    ).toBe(false);
  }, 60000);

  it("사용자 동시 편집(M23): 저장 후 진행이면 그대로 쓴다, 읽기 도구는 묻지 않는다", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const provider = new ScriptedProvider([
      call("read_file", { path: "a.txt" }),
      call("edit_file", { path: "a.txt", old_text: "hello", new_text: "bye" }),
      answer("고쳤다"),
    ]);
    const asked: string[][] = [];
    const { a } = agent(provider, {
      plan: false,
      beforeWrite: (request) => {
        asked.push(request.paths);
        return Promise.resolve({ proceed: true });
      },
    });
    await a.run("a.txt 를 고쳐라");
    expect(asked).toEqual([["a.txt"]]);
    expect(readFileSync(path.join(project.root, "a.txt"), "utf8")).toBe(
      "bye\n",
    );
  }, 60000);

  it("읽은 뒤 바뀐 파일(M23): 편집하지 않고 다시 읽으라고 돌려주고, 다시 읽은 뒤에는 고친다", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const root = project.root;
    const provider = new ScriptedProvider([
      call("read_file", { path: "a.txt" }),
      // 모델이 생각하는 사이 사용자가 파일을 고쳤다
      (): ChatResponse => {
        writeFileSync(path.join(root, "a.txt"), "hello world\n");
        return {
          content: "",
          reasoning: "",
          toolCalls: [
            {
              id: "x1",
              name: "edit_file",
              arguments: JSON.stringify({
                path: "a.txt",
                old_text: "hello",
                new_text: "bye",
              }),
            },
          ],
          finishReason: "tool_calls",
          usage: undefined,
        };
      },
      call("read_file", { path: "a.txt" }),
      call("edit_file", {
        path: "a.txt",
        old_text: "hello world",
        new_text: "bye world",
      }),
      answer("다시 읽고 고쳤다"),
    ]);
    const { a } = agent(provider, { plan: false });
    await a.run("a.txt 를 고쳐라");
    const tools =
      provider.requests[2]?.messages.filter(
        (m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool",
      ) ?? [];
    expect(tools.at(-1)?.content).toContain("읽은 뒤 파일이 바뀌었습니다");
    expect(readFileSync(path.join(root, "a.txt"), "utf8")).toBe("bye world\n");
  }, 60000);

  it("모델 오류는 failed 로 끝난다", async () => {
    project = tempProject({ "a.txt": "x" });
    const provider = new ScriptedProvider([
      () => Promise.reject(new Error("서버 없음")),
    ]);
    const { a } = agent(provider, { plan: false });
    const result = await a.run("무엇이든");
    expect(result).toMatchObject({ status: "failed", summary: "서버 없음" });
    expect(existsSync(result.logFile)).toBe(true);
  }, 60000);
});

describe.runIf(windows)("모델 서버 장애 일시 정지(PRD 7.7)", () => {
  const down = () => (): never => {
    throw new ModelError("network", "연결 거부");
  };

  it("멈춘 채 묻고, 다시 시도하면 같은 대화로 이어 간다", async () => {
    project = tempProject({ "a.txt": "hello\n" });
    const provider = new ScriptedProvider([
      answer("1. 읽는다"),
      down(),
      down(),
      call("read_file", { path: "a.txt" }),
      answer("읽었다"),
    ]);
    const asked: number[] = [];
    const { a, events } = agent(provider, {
      onModelFailure: (failure) => {
        asked.push(failure.pause);
        expect(failure.code).toBe("network");
        return Promise.resolve(true);
      },
    });
    const result = await a.run("a.txt 를 읽어라");
    expect(result.status).toBe("done");
    expect(asked).toEqual([1, 2]);
    expect(events.filter((e) => e.type === "model_paused").length).toBe(2);
    expect(events.filter((e) => e.type === "model_resumed").length).toBe(2);
    // 다시 부를 때 대화가 그대로다(계획이 남아 있다)
    expect(provider.requests[3]?.messages.map((m) => m.content)).toEqual(
      provider.requests[1]?.messages.map((m) => m.content),
    );
  }, 60000);

  it("중지하면 failed, 묻는 쪽이 없으면(평가·비대화형) 묻지 않고 failed, 형식 오류는 멈추지 않는다", async () => {
    project = tempProject({ "a.txt": "x" });
    let r = await agent(new ScriptedProvider([answer("1."), down()]), {
      onModelFailure: () => Promise.resolve(false),
    }).a.run("읽어라");
    expect(r).toMatchObject({
      status: "failed",
      summary: expect.stringContaining("network"),
    });
    r = await agent(new ScriptedProvider([answer("1."), down()])).a.run(
      "읽어라",
    );
    expect(r.status).toBe("failed");
    let asked = 0;
    const badFormat = () => (): never => {
      throw new ModelError("tool_format", "형식");
    };
    r = await agent(new ScriptedProvider([answer("1."), badFormat()]), {
      onModelFailure: () => Promise.resolve(++asked > 0),
    }).a.run("읽어라");
    expect(r.status).toBe("failed");
    expect(asked).toBe(0);
  }, 60000);
});

describe.runIf(windows)("AGENTS.md 계층 로딩(M12)", () => {
  const RULES = {
    "AGENTS.md": "# 루트 규칙\n- 한국어로 주석을 단다\n",
    "web/marker.verify": "",
    "web/ok.txt": "ok",
    "web/a.txt": "a\n",
    "web/AGENTS.md":
      "# 웹 규칙\n- 세미콜론을 쓴다\n\n## 수정 금지\n- `gen/**`\n",
    "web/gen/out.txt": "generated\n",
    "api/marker.verify": "",
    "api/AGENTS.md": "# API 규칙\n- 타입을 단다\n",
  };
  const userTexts = (messages: readonly ChatMessage[]): string[] =>
    messages.filter((m) => m.role === "user").map((m) => m.content);

  it("루트는 고정 앞부분에, 서브 프로젝트는 처음 건드릴 때 한 번 — 앞부분은 바뀌지 않는다", async () => {
    project = tempProject(RULES);
    const provider = new ScriptedProvider([
      call("read_file", { path: "web/a.txt" }),
      call("read_file", { path: "web/a.txt" }),
      call("edit_file", { path: "web/a.txt", old_text: "a", new_text: "b" }),
      answer("고쳤다"),
    ]);
    const { a, events } = agent(provider, { plan: false });
    const result = await a.run("a.txt 를 고쳐라");
    expect(result.status).toBe("done");

    const prefix = provider.requests[0]?.messages.slice(0, 2);
    expect(prefix?.[1]?.content).toContain("# 루트 규칙");
    expect(prefix?.[1]?.content).toContain("더 가까운 폴더의 규칙을 따른다");
    for (const request of provider.requests)
      expect(request.messages.slice(0, 2)).toEqual(prefix);

    // 첫 요청에는 서브 프로젝트 규칙이 없고, 첫 읽기 결과 바로 뒤에 한 번 실린다
    expect(JSON.stringify(provider.requests[0]?.messages)).not.toContain(
      "웹 규칙",
    );
    const last = provider.requests.at(-1)?.messages ?? [];
    const loadedAt = last.findIndex(
      (m) => m.role === "user" && m.content.includes("# 웹 규칙"),
    );
    expect(last[loadedAt - 1]?.role).toBe("tool");
    expect(userTexts(last).filter((t) => t.includes("# 웹 규칙"))).toHaveLength(
      1,
    );
    expect(JSON.stringify(last)).not.toContain("API 규칙");
    const loaded = events.flatMap((e) =>
      e.type === "agents_md_loaded" ? [`${e.file}:${e.reason}`] : [],
    );
    expect(loaded).toEqual(["AGENTS.md:root", "web/AGENTS.md:touch"]);
  }, 60000);

  it("규칙을 싣기 전의 수정은 보류하고 규칙을 보여 준 뒤 다시 부르게 한다", async () => {
    project = tempProject(RULES);
    const provider = new ScriptedProvider([
      call("edit_file", { path: "web/a.txt", old_text: "a", new_text: "b" }),
      call("edit_file", { path: "web/a.txt", old_text: "a", new_text: "b" }),
      answer("고쳤다"),
    ]);
    const { a, events } = agent(provider, { plan: false });
    const result = await a.run("고쳐라");
    expect(result).toMatchObject({
      status: "done",
      changedFiles: ["web/a.txt"],
    });
    expect(events.filter((e) => e.type === "tool_deferred")).toHaveLength(1);
    const second = provider.requests[1]?.messages ?? [];
    expect(second.at(-2)).toMatchObject({
      role: "tool",
      content: expect.stringContaining("실행하지 않았다"),
    });
    expect(second.at(-1)).toMatchObject({
      role: "user",
      content: expect.stringContaining("# 웹 규칙"),
    });
  }, 60000);

  it("지시문이 서브 프로젝트를 말하면 계획 전에 싣는다", async () => {
    project = tempProject(RULES);
    const provider = new ScriptedProvider([
      answer("1. api 를 본다"),
      answer("볼 것이 없다"),
    ]);
    const { a } = agent(provider);
    await a.run("api 폴더의 타입을 점검해라");
    const planRequest = provider.requests[0]?.messages ?? [];
    expect(planRequest[2]).toMatchObject({
      role: "user",
      content: expect.stringContaining("# API 규칙"),
    });
    expect(planRequest[3]?.content).toContain("api 폴더의 타입을 점검해라");
    expect(JSON.stringify(planRequest)).not.toContain("웹 규칙");
  }, 60000);

  it("수정 금지 절의 경로는 자동 모드에서도 승인을 묻는다(설정에 들어가지 않는다)", async () => {
    project = tempProject(RULES);
    const provider = new ScriptedProvider([
      call("read_file", { path: "web/gen/out.txt" }),
      call("edit_file", {
        path: "web/gen/out.txt",
        old_text: "generated",
        new_text: "changed",
      }),
      call("edit_file", { path: "web/a.txt", old_text: "a", new_text: "b" }),
      answer("고쳤다"),
    ]);
    const { a, requests } = agent(provider, { plan: false });
    await a.run("고쳐라");
    expect(requests.map((r) => r.tool)).toEqual(["edit_file"]);
    expect(requests[0]?.grade).toBe("write_protected");
    expect(a.gate.mode).toBe("auto");
  }, 60000);

  it("상한을 넘으면 금지 절은 원문, 나머지는 모델이 요약하고 다음 작업은 캐시를 쓴다", async () => {
    project = tempProject({
      "AGENTS.md": `# 루트 규칙\n${"길게 설명한다. ".repeat(300)}\n\n## 금지 명령\n- svn commit\n`,
    });
    const profile = {
      ...(settings.profiles["gemma-small"] as NonNullable<
        Settings["profiles"][string]
      >),
      agentsMdFileChars: 1500,
    };
    const first = new ScriptedProvider([answer("- 규칙 요약본"), answer("끝")]);
    const run1 = agent(first, { plan: false, profile });
    await run1.a.run("아무것도 하지 마라");
    expect(first.requests[0]?.messages.at(-1)?.content).toContain("AGENTS.md");
    const context = first.requests[1]?.messages[1]?.content ?? "";
    expect(context).toContain("- 규칙 요약본");
    expect(context).toContain("## 금지 명령\n- svn commit");
    const loaded = run1.events.find((e) => e.type === "agents_md_loaded");
    expect(loaded).toMatchObject({
      summarized: true,
      overLimit: true,
      summaryFile: expect.stringContaining("agents-md"),
    });

    const second = new ScriptedProvider([answer("끝")]);
    await agent(second, { plan: false, profile }).a.run("아무것도 하지 마라");
    expect(second.requests).toHaveLength(1);
    expect(second.requests[0]?.messages[1]?.content).toBe(context);
  }, 60000);
});

describe("컨텍스트 압축", () => {
  const pinned: ChatMessage[] = [
    { role: "system", content: "시스템" },
    { role: "user", content: "지시" },
  ];
  function steps(n: number, size: number): ChatMessage[] {
    return Array.from({ length: n }, (_, i): ChatMessage[] => [
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: `t${i}`, name: "read_file", arguments: "{}" }],
      },
      {
        role: "tool",
        toolCallId: `t${i}`,
        name: "read_file",
        content: `결과 ${i}\n${"x".repeat(size)}`,
      },
    ]).flat();
  }

  it("예산 안이면 그대로", () => {
    const messages = [...pinned, ...steps(2, 10)];
    expect(compactMessages(messages, 2, 100000).messages).toEqual(messages);
  });

  it("오래된 도구 출력부터 자르고, 그래도 넘으면 요약한다 — 고정 앞부분과 도구 호출 짝은 유지", () => {
    const messages = [...pinned, ...steps(20, 2000)];
    const result = compactMessages(messages, 2, 3000);
    expect(result.afterTokens).toBeLessThan(result.beforeTokens);
    expect(result.messages.slice(0, 2)).toEqual(pinned);
    expect(result.messages[2]?.content).toContain("이전 단계 요약");
    for (const [i, m] of result.messages.entries()) {
      if (m.role === "tool")
        expect(["assistant", "tool"]).toContain(result.messages[i - 1]?.role);
    }
    expect(estimateTokens(result.messages)).toBe(result.afterTokens);
  });
});

describe("도우미", () => {
  it("maskSecrets", () => {
    expect(
      maskSecrets(
        'API_KEY=abc123 token: "xyz" Bearer eyJhbGci.x.y sk-abcdefghijklmnopqrstuvwx',
      ),
    ).toBe('API_KEY=**** token: "****" **** ****');
    expect(maskSecrets("password=hunter2;")).toBe("password=****;");
    expect(maskSecrets("값 my-secret-value 끝", ["my-secret-value"])).toBe(
      "값 **** 끝",
    );
  });

  it("detectLanguages: 루트 파일로 언어 프로필과 검증 명령을 고른다", () => {
    const p = tempProject({
      "package.json": '{"scripts":{"test":"vitest run"}}',
      "eslint.config.js": "export default [];",
      "pom.xml": "<project/>",
    });
    try {
      const found = detectLanguages(
        p.root,
        parseSettings(DEFAULT_SETTINGS, "d"),
      );
      expect(found.names).toEqual(["node", "java-maven"]);
      expect(found.verifyCommands).toEqual([
        "npm test",
        "npx --no eslint .",
        "mvn -q test",
      ]);
    } finally {
      p.cleanup();
    }
  });

  it("detectLanguages: 조건에 맞지 않는 검증 명령은 빼낸다(설정 없는 린트·npm init 자리표시 test)", () => {
    const placeholder = tempProject({
      "package.json":
        '{"scripts":{"test":"echo \\"Error: no test specified\\" && exit 1"}}',
    });
    const noScripts = tempProject({ "package.json": "{}" });
    const broken = tempProject({ "package.json": "{ 깨짐" });
    try {
      for (const p of [placeholder, noScripts, broken]) {
        const found = detectLanguages(
          p.root,
          parseSettings(DEFAULT_SETTINGS, "d"),
        );
        expect(found.names).toEqual(["node"]);
        expect(found.verifyCommands).toEqual([]);
      }
    } finally {
      placeholder.cleanup();
      noScripts.cleanup();
      broken.cleanup();
    }
  });
});
