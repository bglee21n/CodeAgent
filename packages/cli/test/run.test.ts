import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { delta, sse, startFakeServer, type FakeServer } from "../../core/test/helpers/fake-server.js";
import type { LineAsker } from "../src/approval.js";
import { run } from "../src/main.js";

let home: string;
let project: string;
let saved: string | undefined;
let server: FakeServer | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-run-"));
  project = path.join(home, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.txt"), "hello\n");
  saved = process.env["CODEAGENT_HOME"];
  process.env["CODEAGENT_HOME"] = home;
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (saved === undefined) delete process.env["CODEAGENT_HOME"];
  else process.env["CODEAGENT_HOME"] = saved;
  rmSync(home, { recursive: true, force: true });
});

function writeSettings(baseUrl: string): void {
  mkdirSync(path.join(home, "config"), { recursive: true });
  writeFileSync(
    path.join(home, "config", "settings.json"),
    JSON.stringify({
      models: [{ id: "local-gemma", baseUrl, model: "fake", profile: "gemma-small", external: false }],
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    }),
  );
}

async function cli(args: string[], answers: string[] = []): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const asker: LineAsker = { question: () => Promise.resolve(answers.shift() ?? "") };
  const code = await run(args, { out: (l) => out.push(l), err: (l) => out.push(l) }, { asker });
  return { code, out: out.join("\n") };
}

describe.runIf(process.platform === "win32")("codeagent run · checkpoint", () => {
  it("작업을 끝까지 돌리고, 체크포인트로 되돌린다", async () => {
    server = await startFakeServer(
      sse(delta({ content: "1. a.txt 를 고친다" }, "stop")),
      sse(
        delta(
          { tool_calls: [{ index: 0, id: "c1", function: { name: "edit_file", arguments: '{"path":"a.txt","old_text":"hello","new_text":"hi"}' } }] },
          "tool_calls",
        ),
      ),
      sse(delta({ content: "a.txt 를 고쳤습니다." }, "stop")),
    );
    writeSettings(server.url);

    const result = await cli(["run", "a.txt 의 hello 를 hi 로", "--project", project, "--mode", "auto"], ["y"]);
    expect(result.out).toContain("처음 여는 폴더입니다");
    expect(result.out).toContain("계획:");
    expect(result.out).toContain("▶ edit_file a.txt  [write → report]");
    expect(result.out).toContain("+hi");
    expect(result.out).toContain("완료 — 2단계");
    expect(result.code).toBe(0);
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hi\n");

    const list = await cli(["checkpoint", "list", "--project", project]);
    const lines = list.out.split("\n");
    const start = lines.find((l) => l.includes("작업 시작"));
    expect(start).toBeDefined();
    const id = start?.split(/\s+/)[0] ?? "";

    const diff = await cli(["checkpoint", "diff", id, "--project", project]);
    expect(diff.out).toContain("+hi");

    const declined = await cli(["checkpoint", "restore", id, "--project", project], ["n"]);
    expect(declined.code).toBe(1);
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hi\n");

    const restored = await cli(["checkpoint", "restore", id, "--project", project, "--yes"]);
    expect(restored.code).toBe(0);
    expect(restored.out).toContain("되돌렸습니다");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");
  }, 60000);

  it("승인 모드에서 터미널로 묻고, 거절하면 바꾸지 않는다", async () => {
    server = await startFakeServer(
      sse(
        delta(
          { tool_calls: [{ index: 0, id: "c1", function: { name: "edit_file", arguments: '{"path":"a.txt","old_text":"hello","new_text":"hi"}' } }] },
          "tool_calls",
        ),
      ),
      sse(delta({ content: "바꾸지 않았습니다." }, "stop")),
    );
    writeSettings(server.url);
    const result = await cli(["run", "고쳐라", "--project", project, "--mode", "approve", "--no-plan"], ["y", "싫어"]);
    expect(result.out).toContain("[승인 요청 a1] edit_file — 파일 수정");
    expect(result.out).toContain("→ a1: 거절 (싫어)");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");
  }, 60000);

  it("규칙 후보(M30): 대화형이면 작업 뒤 diff 승인으로 반영, 비대화형이면 만들지 않는다", async () => {
    const rules = JSON.stringify({ rules: [{ sentence: 1, rule: "커밋 메시지는 한국어로 쓴다", scope: ".", heading: "공통 규칙" }] });
    server = await startFakeServer(sse(delta({ content: "끝" }, "stop")), sse(delta({ content: "끝" }, "stop")), sse(delta({ content: rules }, "stop")));
    writeSettings(server.url);
    const quiet = await cli(["run", "앞으로 커밋 메시지는 한국어로 써라", "--project", project, "--mode", "auto", "--no-plan"], ["y"]);
    expect(quiet.code).toBe(0);
    expect(server.requests).toHaveLength(1);
    expect(quiet.out).not.toContain("규칙 후보");
    const out: string[] = [];
    const answers = ["y"];
    const asker: LineAsker = { question: () => Promise.resolve(answers.shift() ?? "") };
    await run(["run", "앞으로 커밋 메시지는 한국어로 써라", "--project", project, "--mode", "auto", "--no-plan"], { out: (l) => out.push(l), err: (l) => out.push(l) }, { asker, interactive: true });
    const text = out.join("\n");
    expect(text).toContain("AGENTS.md 규칙 후보 1개");
    expect(text).toContain("[1] 커밋 메시지는 한국어로 쓴다");
    expect(text).toContain("보호 파일 수정");
    expect(text).toContain("→ 반영: AGENTS.md");
    expect(readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe("## 공통 규칙\n\n- 커밋 메시지는 한국어로 쓴다\n");
  }, 60000);

  it("신뢰하지 않으면 읽기 전용, 한 번 신뢰하면 다시 묻지 않는다", async () => {
    server = await startFakeServer(
      sse(
        delta(
          { tool_calls: [{ index: 0, id: "c1", function: { name: "edit_file", arguments: '{"path":"a.txt","old_text":"hello","new_text":"hi"}' } }] },
          "tool_calls",
        ),
      ),
      sse(delta({ content: "읽기 전용이라 못 바꿨습니다." }, "stop")),
    );
    writeSettings(server.url);
    const ro = await cli(["run", "고쳐라", "--project", project, "--mode", "auto", "--no-plan"], ["n"]);
    expect(ro.out).toContain("읽기 전용으로 진행합니다");
    expect(ro.out).toContain("(읽기 전용 — 신뢰하지 않은 폴더)");
    expect(ro.out).toContain("✗ edit_file: 정책");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");

    expect((await cli(["trust", "add", project])).code).toBe(0);
    expect((await cli(["trust", "list"])).out).toContain(project);
    expect((await cli(["trust", "remove", project])).code).toBe(0);
    expect((await cli(["trust", "remove", project])).code).toBe(1);
  }, 60000);

  it("config show·validate: 출처와 버린 워크스페이스 값", async () => {
    writeSettings("http://127.0.0.1:9/v1");
    mkdirSync(path.join(project, ".vscode"));
    writeFileSync(
      path.join(project, ".vscode", "settings.json"),
      '{ "codeagent.files.ignore": ["private/**"], "codeagent.shell.executable": "cmd.exe" }',
    );
    const untrusted = await cli(["config", "show", "files.ignore", "--project", project]);
    expect(untrusted.out).toContain("읽지 않음(신뢰하지 않은 폴더)");
    expect(untrusted.out).not.toContain("private/**");

    await cli(["trust", "add", project]);
    const shown = await cli(["config", "show", "files.ignore", "--project", project]);
    expect(shown.code).toBe(0);
    expect(shown.out).toMatch(/files\.ignore = \[.*"private\/\*\*"\] {2}\[워크스페이스\]/);
    expect(shown.out).toContain("워크스페이스 설정 무시 — shell.executable");
    expect((await cli(["config", "show", "retry.attempts"])).out).toContain("retry.attempts = 1  [사용자]");
    expect((await cli(["config", "show", "shell.executable"])).out).toContain("[기본값]");
    const validate = await cli(["config", "validate", "--project", project]);
    expect(validate.code).toBe(1);
    expect(validate.out).toContain("문제 1건");
    expect((await cli(["config", "show", "없는키"])).code).toBe(2);
  });

  it("init: 초안을 보여 주고 승인받아 만든다 — 거절하면 만들지 않는다", async () => {
    writeSettings("http://127.0.0.1:9/v1");
    mkdirSync(path.join(project, "web"));
    writeFileSync(path.join(project, "web", "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));

    const dry = await cli(["init", "--project", project, "--dry-run"]);
    expect(dry.code).toBe(0);
    expect(dry.out).toContain("===== web/AGENTS.md (템플릿 node) =====");
    expect(dry.out).toContain("- `npm test` — `vitest`");
    expect(existsSync(path.join(project, "AGENTS.md"))).toBe(false);

    // 신뢰하지 않으면 쓰지 않는다
    expect((await cli(["init", "--project", project], ["n"])).code).toBe(1);

    // 신뢰 → 루트 거절 → web 승인
    const made = await cli(["init", "--project", project], ["y", "n", "y"]);
    expect(made.code).toBe(0);
    expect(made.out).toContain("보호 파일 수정");
    expect(made.out).toContain("+## 빌드·테스트·린트");
    expect(made.out).toContain("건너뜀: AGENTS.md");
    expect(existsSync(path.join(project, "AGENTS.md"))).toBe(false);
    expect(readFileSync(path.join(project, "web", "AGENTS.md"), "utf8")).toContain("# web 작업 규칙");

    // 다시 돌리면 남은 루트만
    const again = await cli(["init", "--project", project, "--dry-run"]);
    expect(again.out).toContain("===== AGENTS.md");
    expect(again.out).not.toContain("web/AGENTS.md (");
  });

  it("run 은 AGENTS.md 없는 폴더를 처음 열 때 한 번 init 을 권한다", async () => {
    server = await startFakeServer(sse(delta({ content: "할 일 없음" }, "stop")), sse(delta({ content: "할 일 없음" }, "stop")));
    writeSettings(server.url);
    const first = await cli(["run", "아무것도", "--project", project, "--no-plan"], ["y"]);
    expect(first.out).toContain("codeagent init --project");
    const second = await cli(["run", "아무것도", "--project", project, "--no-plan"]);
    expect(second.out).not.toContain("codeagent init --project");
  });

  it("project: 서브 프로젝트 표", async () => {
    writeSettings("http://127.0.0.1:9/v1");
    const empty = await cli(["project", "--project", project]);
    expect(empty.code).toBe(0);
    expect(empty.out).toContain("서브 프로젝트가 없습니다");

    mkdirSync(path.join(project, "web"));
    writeFileSync(path.join(project, "web", "package.json"), JSON.stringify({ scripts: { test: "vitest" }, dependencies: { react: "19" } }));
    mkdirSync(path.join(project, "api"));
    writeFileSync(path.join(project, "api", "pyproject.toml"), "[project]\n");
    writeFileSync(path.join(project, "api", "AGENTS.md"), "# 규칙\n");
    const shown = await cli(["project", "--project", project]);
    expect(shown.code).toBe(0);
    const lines = shown.out.split("\n");
    expect(lines.find((l) => l.startsWith("api "))).toMatch(/^api\s+python\s+pytest\s+있음$/);
    expect(lines.find((l) => l.startsWith("web "))).toMatch(/^web\s+node, react\s+npm test\s+-$/);
    expect((await cli(["project", "x"])).code).toBe(2);
  });

  it("잘못된 사용은 종료 코드 2", async () => {
    expect((await cli(["run"])).code).toBe(2);
    expect((await cli(["run", "x", "--mode", "yolo"])).code).toBe(2);
    expect((await cli(["run", "x", "--project", path.join(home, "없음")])).code).toBe(2);
    expect((await cli(["checkpoint"])).code).toBe(2);
    expect((await cli(["run", "--help"])).out).toContain("--no-verify");
  });
});

describe.runIf(process.platform === "win32")("codeagent model enable|allow|deny|list · 처음 보낼 때 확인(M32)", () => {
  function writeExternal(baseUrl: string): void {
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(
      path.join(home, "config", "settings.json"),
      JSON.stringify({
        models: [
          { id: "local-gemma", baseUrl, model: "fake", profile: "gemma-small", external: false },
          { id: "cloud", baseUrl, model: "big", profile: "gemma-small", external: true },
        ],
        retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      }),
    );
  }
  async function interactive(args: string[], answers: string[]): Promise<{ code: number; out: string }> {
    const out: string[] = [];
    const asker: LineAsker = { question: () => Promise.resolve(answers.shift() ?? "") };
    const code = await run(args, { out: (l) => out.push(l), err: (l) => out.push(l) }, { asker, interactive: true });
    return { code, out: out.join("\n") };
  }

  it("허용 전에는 고를 수 없고, 허용 뒤 처음 한 번 묻는다. deny 하면 다시 막힌다", async () => {
    server = await startFakeServer(sse(delta({ content: "끝났습니다." }, "stop")));
    writeExternal(server.url);
    await cli(["trust", "add", project]);
    const task = ["run", "답하라", "--project", project, "--model", "cloud", "--no-plan", "--mode", "auto"];

    const off = await interactive(task, []);
    expect(off.code).toBe(2);
    expect(off.out).toContain("상용 모델이 꺼져 있습니다");

    expect((await cli(["model", "enable"])).code).toBe(0);
    const notAllowed = await interactive(task, []);
    expect(notAllowed.out).toContain("허용 목록에 없습니다");
    expect((await cli(["model", "allow", project])).code).toBe(0);
    expect((await cli(["model", "list"])).out).toContain(project);

    // 비대화형(묻는 곳 없음)이면 보내지 않는다
    const batch = await cli(task);
    expect(batch.code).toBe(2);
    expect(batch.out).toContain("확인이 필요한데");
    const declined = await interactive(task, ["n"]);
    expect(declined.out).toContain("외부 모델로 처음 보냅니다");
    expect(declined.code).toBe(2);
    expect(server.requests).toHaveLength(0);

    const accepted = await interactive(task, ["y"]);
    expect(accepted.code).toBe(0);
    const again = await interactive(task, []);
    expect(again.out).not.toContain("처음 보냅니다");
    expect(again.code).toBe(0);
    expect((await cli(["model", "list"])).out).toContain("처음 보낼 때 확인한 기록");

    const denied = await cli(["model", "deny", project]);
    expect(denied.out).toContain("확인 기록 1건 삭제");
    expect((await interactive(task, [])).out).toContain("허용 목록에 없습니다");
    expect((await cli(["model", "nope"])).code).toBe(2);
  }, 60000);
});

describe.runIf(process.platform === "win32")("codeagent model add|remove — 공급자 등록(M34)", () => {
  it("Anthropic 형식 외부 모델을 등록해 허용·확인 뒤 작업을 끝내고, remove 로 지운다", async () => {
    // Messages API 스트림을 흉내 내는 가짜 공급자
    server = await startFakeServer((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of [
        { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "끝났습니다." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
      ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
    writeSettings("http://127.0.0.1:9/v1");
    process.env["CODEAGENT_TEST_CLAUDE_KEY"] = "claude-key-abcdef";
    try {
      const added = await cli(["model", "add", "claude", "--api", "anthropic", "--base-url", server.url, "--model", "claude-x", "--key-env", "CODEAGENT_TEST_CLAUDE_KEY"]);
      expect(added.code).toBe(0);
      expect(added.out).toContain("anthropic, 프로필 commercial-anthropic, 외부");
      expect(added.out).toContain("codeagent model enable");
      expect((await cli(["model", "add", "claude", "--api", "openai", "--base-url", server.url, "--model", "x"])).code).toBe(1);
      expect((await cli(["model", "add", "x", "--api", "nope", "--base-url", server.url, "--model", "x"])).code).toBe(2);

      await cli(["trust", "add", project]);
      await cli(["model", "enable"]);
      await cli(["model", "allow", project]);
      const out: string[] = [];
      const answers = ["y"];
      const code = await run(
        ["run", "답하라", "--project", project, "--model", "claude", "--no-plan", "--mode", "auto"],
        { out: (l) => out.push(l), err: (l) => out.push(l) },
        { asker: { question: () => Promise.resolve(answers.shift() ?? "") }, interactive: true },
      );
      expect(out.join("\n")).toContain("외부 모델로 보냄");
      expect(code).toBe(0);
      expect(server.requests[0]?.headers["x-api-key"]).toBe("claude-key-abcdef");

      const removed = await cli(["model", "remove", "claude"]);
      expect(removed.code).toBe(0);
      expect((await cli(["model", "list"])).out).not.toContain("claude-x");
    } finally {
      delete process.env["CODEAGENT_TEST_CLAUDE_KEY"];
    }
  }, 60000);
});

describe.runIf(process.platform === "win32")("codeagent usage·model cost|limit — 호출량·월 한도(M35)", () => {
  it("단가가 있는 외부 모델의 비용이 장부에 쌓이고, 월 한도에 닿으면 다음 작업을 시작하지 않는다", async () => {
    server = await startFakeServer((res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const e of [
        { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "끝났습니다." } },
        { type: "content_block_stop", index: 0 },
        { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
        { type: "message_stop" },
      ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
      res.end();
    });
    writeSettings("http://127.0.0.1:9/v1");
    process.env["CODEAGENT_TEST_CLAUDE_KEY"] = "claude-key-abcdef";
    try {
      expect((await cli(["model", "add", "claude", "--api", "anthropic", "--base-url", server.url, "--model", "claude-x", "--key-env", "CODEAGENT_TEST_CLAUDE_KEY", "--cost", "bad"])).code).toBe(2);
      expect((await cli(["model", "add", "claude", "--api", "anthropic", "--base-url", server.url, "--model", "claude-x", "--key-env", "CODEAGENT_TEST_CLAUDE_KEY", "--cost", "3 15 USD"])).code).toBe(0);
      await cli(["trust", "add", project]);
      await cli(["model", "enable"]);
      await cli(["model", "allow", project]);
      const limited = await cli(["model", "limit", "0.00001", "USD"]);
      expect(limited.code).toBe(0);
      expect(limited.out).toContain("월 한도: 0.000010 USD");
      expect((await cli(["model", "list"])).out).toContain("claude — claude-x");

      const go = async (): Promise<{ code: number; out: string }> => {
        const out: string[] = [];
        const answers = ["y"];
        const code = await run(
          ["run", "답하라", "--project", project, "--model", "claude", "--no-plan", "--mode", "auto"],
          { out: (l) => out.push(l), err: (l) => out.push(l) },
          { asker: { question: () => Promise.resolve(answers.shift() ?? "") }, interactive: true },
        );
        return { code, out: out.join("\n") };
      };
      const first = await go();
      expect(first.code).toBe(0);
      expect(first.out).toContain("모델 호출 1회 · 입력 5 · 출력 3 토큰 · 0.000060 USD");
      const second = await go();
      expect(second.code).not.toBe(0);
      expect(second.out).toContain("월 한도에 닿았습니다");
      expect(server.requests).toHaveLength(1);

      const usage = await cli(["usage"]);
      expect(usage.code).toBe(0);
      expect(usage.out).toContain("외부(상용): 모델 호출 1회");
      expect(usage.out).toContain("닿음");
      expect((await cli(["usage", "--month", "12"])).code).toBe(2);
      expect((await cli(["model", "limit", "off"])).code).toBe(0);
      expect((await cli(["model", "cost", "claude", "off"])).out).toContain("단가를 지웠습니다");
    } finally {
      delete process.env["CODEAGENT_TEST_CLAUDE_KEY"];
    }
  }, 60000);
});

describe.runIf(process.platform === "win32")("codeagent model route — 계획 모델(M36)", () => {
  const anthropicSay = (text: string) => (res: import("node:http").ServerResponse): void => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of [
      { type: "message_start", message: { usage: { input_tokens: 5, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ]) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  };

  it("계획만 외부 모델, 실행은 로컬. 허용이 없거나 확인을 거절하면 로컬로 계획하고 알린다", async () => {
    // 로컬(작업 모델): 계획이 오면 계획, 실행이 오면 답 — 순서대로
    server = await startFakeServer(sse(delta({ content: "끝났습니다." }, "stop")));
    const cloud = await startFakeServer(anthropicSay("1. 읽는다\n2. 답한다"));
    try {
      writeSettings(server.url);
      process.env["CODEAGENT_TEST_CLAUDE_KEY"] = "claude-key-abcdef";
      await cli(["model", "add", "claude", "--api", "anthropic", "--base-url", cloud.url, "--model", "claude-x", "--key-env", "CODEAGENT_TEST_CLAUDE_KEY"]);
      expect((await cli(["model", "route", "plan", "없음"])).code).toBe(1);
      const routed = await cli(["model", "route", "plan", "claude"]);
      expect(routed.code).toBe(0);
      expect(routed.out).toContain("외부");
      await cli(["trust", "add", project]);

      const go = async (answers: string[]): Promise<{ code: number; out: string }> => {
        const out: string[] = [];
        const code = await run(
          ["run", "답하라", "--project", project, "--model", "local-gemma", "--mode", "auto"],
          { out: (l) => out.push(l), err: (l) => out.push(l) },
          { asker: { question: () => Promise.resolve(answers.shift() ?? "") }, interactive: true },
        );
        return { code, out: out.join("\n") };
      };

      // 1) 상용 모델이 꺼져 있다 → 로컬로 계획
      const off = await go([]);
      expect(off.code).toBe(0);
      expect(off.out).toContain("계획 모델 claude 를 쓰지 않고 local-gemma 로 계획합니다");
      expect(cloud.requests).toHaveLength(0);
      expect(server.requests).toHaveLength(2);

      // 2) 켜고 허용했지만 처음 보낼 때 확인을 거절 → 로컬로 계획(작업은 실패하지 않는다)
      await cli(["model", "enable"]);
      await cli(["model", "allow", project]);
      const declined = await go(["n"]);
      expect(declined.code).toBe(0);
      expect(declined.out).toContain("로 계획합니다");
      expect(cloud.requests).toHaveLength(0);

      // 3) 확인하면 계획 호출 하나만 외부로, 실행은 로컬
      const before = server.requests.length;
      const ok = await go(["y"]);
      expect(ok.code).toBe(0);
      expect(ok.out).toContain("(계획 모델 claude (claude-x))");
      expect(cloud.requests).toHaveLength(1);
      expect(JSON.stringify(cloud.requests[0]?.body)).not.toContain('"tools"');
      expect(server.requests.length - before).toBe(1);
      // 실행 단계가 받은 대화에 외부 모델의 계획이 들어 있다
      expect(JSON.stringify(server.requests.at(-1)?.body)).toContain("1. 읽는다");

      // --no-plan 이면 계획 모델을 쓰지 않는다
      const noPlan = await cli(["run", "답하라", "--project", project, "--model", "local-gemma", "--mode", "auto", "--no-plan"]);
      expect(noPlan.code).toBe(0);
      expect(cloud.requests).toHaveLength(1);

      // 계획 모델을 지우면 routing.plan 도 지운다
      expect((await cli(["model", "remove", "claude"])).code).toBe(0);
      expect((await cli(["model", "list"])).out).toContain("계획 모델: 없음");
    } finally {
      delete process.env["CODEAGENT_TEST_CLAUDE_KEY"];
      await cloud.close();
    }
  }, 60000);
});
