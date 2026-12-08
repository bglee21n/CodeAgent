import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { TaskEventParams, TaskFinishedParams } from "@codeagent/protocol";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { delta, sse, startFakeServer, type FakeServer } from "../../core/test/helpers/fake-server.js";
import { CoreClient, coreEnv, type CoreClientOptions } from "../src/core/core-client.js";
import { AUTO_RESTARTS, CoreSupervisor } from "../src/core/supervisor.js";

const serverBundle = fileURLToPath(new URL("../out/server.mjs", import.meta.url));

/** 이 PC 의 VS Code(Code.exe). CODEAGENT_TEST_VSCODE → 사용자 설치 기록 → 흔한 위치 */
export function findVsCode(): string | undefined {
  const env = process.env["CODEAGENT_TEST_VSCODE"];
  if (env !== undefined && existsSync(env)) return env;
  if (process.platform !== "win32") return undefined;
  const candidates = [
    path.join(process.env["LOCALAPPDATA"] ?? "", "Programs", "Microsoft VS Code", "Code.exe"),
    path.join(process.env["ProgramFiles"] ?? "C:\\Program Files", "Microsoft VS Code", "Code.exe"),
  ];
  const reg = spawnSync("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall", "/s", "/v", "InstallLocation"], { encoding: "utf8" });
  for (const m of (reg.stdout ?? "").matchAll(/InstallLocation\s+REG_SZ\s+(.*Microsoft VS Code.*)/g)) candidates.unshift(path.join((m[1] ?? "").trim(), "Code.exe"));
  return candidates.find((c) => existsSync(c));
}

describe("coreEnv", () => {
  it("VS Code 내부 변수·Node 옵션을 빼고 ELECTRON_RUN_AS_NODE 를 켠다", () => {
    const env = coreEnv({ PATH: "p", VSCODE_PID: "1", ELECTRON_NO_ASAR: "1", NODE_OPTIONS: "--require x", APPDATA: "a" }, { CODEAGENT_MINGIT: "m" });
    expect(env).toEqual({ PATH: "p", APPDATA: "a", ELECTRON_RUN_AS_NODE: "1", CODEAGENT_MINGIT: "m" });
  });
});

describe("CoreSupervisor", () => {
  class FakeClient {
    running = false;
    starts = 0;
    constructor(readonly options: CoreClientOptions) {}
    get info() {
      return undefined;
    }
    start() {
      this.running = true;
      this.starts++;
      return Promise.resolve({});
    }
    stop() {
      this.running = false;
      this.options.listeners?.onExit?.({ code: 0, signal: null, expected: true });
      return Promise.resolve();
    }
    crash() {
      this.running = false;
      this.options.listeners?.onExit?.({ code: 1, signal: null, expected: false });
    }
  }

  it("비정상 종료면 진행 중 작업을 실패로 끝내고, 3회까지 자동으로 다시 띄운 뒤에는 묻는다", async () => {
    const clients: FakeClient[] = [];
    const finished: TaskFinishedParams[] = [];
    const asked: string[] = [];
    const sup = new CoreSupervisor({
      client: { serverPath: "s", execPath: "e", env: {}, projectRoot: "p", trusted: true, host: { approve: () => Promise.resolve({ approved: false }) } },
      listeners: { onTaskFinished: (p) => finished.push(p) },
      askRestart: (reason) => {
        asked.push(reason);
        return Promise.resolve(false);
      },
      create: (o) => {
        const c = new FakeClient(o);
        clients.push(c);
        return c as unknown as CoreClient;
      },
    });
    await sup.get();
    sup.markTask("t1");
    for (let i = 0; i < AUTO_RESTARTS + 1; i++) {
      clients.at(-1)?.crash();
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(finished).toHaveLength(1);
    expect(finished[0]).toMatchObject({ taskId: "t1" });
    expect(finished[0]?.error).toContain("비정상 종료");
    expect(clients).toHaveLength(AUTO_RESTARTS + 1);
    expect(asked).toHaveLength(1);
    expect(sup.current()).toBeUndefined();
    await sup.get();
    expect(clients).toHaveLength(AUTO_RESTARTS + 2);
    await sup.dispose();
  });
});

let home: string;
let project: string;
let saved: string | undefined;
let model: FakeServer | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-ext-"));
  project = path.join(home, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.txt"), "hello\n");
  saved = process.env["CODEAGENT_HOME"];
});

afterEach(async () => {
  await model?.close();
  model = undefined;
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

describe.runIf(existsSync(serverBundle) && process.platform === "win32")("CoreClient — 번들한 코어(out/server.mjs)", () => {
  it("node 로 띄워 작업 하나를 승인과 함께 끝내고, stop 으로 끝난다", async () => {
    model = await startFakeServer(
      sse(delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "edit_file", arguments: '{"path":"a.txt","old_text":"hello","new_text":"hi"}' } }] }, "tool_calls")),
      sse(delta({ content: "고쳤습니다." }, "stop")),
    );
    writeSettings(model.url);
    const events: TaskEventParams[] = [];
    let resolveDone: (p: TaskFinishedParams) => void = () => undefined;
    const done = new Promise<TaskFinishedParams>((r) => (resolveDone = r));
    const exits: boolean[] = [];
    const client = new CoreClient({
      serverPath: serverBundle,
      execPath: process.execPath,
      env: coreEnv(process.env, { CODEAGENT_HOME: home }),
      projectRoot: project,
      trusted: true,
      host: { approve: () => Promise.resolve({ approved: true }) },
      listeners: { onTaskEvent: (p) => events.push(p), onTaskFinished: (p) => resolveDone(p), onExit: (i) => exits.push(i.expected) },
    });
    const info = await client.start();
    expect(info.settings.models[0]?.id).toBe("local-gemma");
    const started = await client.startTask({ goal: "고쳐라", mode: "approve", plan: false });
    const finished = await done;
    expect(finished.taskId).toBe(started.taskId);
    expect(finished.result?.status).toBe("done");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hi\n");
    expect(events.some((e) => e.event.type === "checkpoint")).toBe(true);
    await client.stop();
    expect(client.running).toBe(false);
    expect(exits).toEqual([true]);
  }, 60000);
});

const vscodeExe = findVsCode();

describe.runIf(existsSync(serverBundle) && vscodeExe !== undefined)("CoreClient — VS Code 에 들어 있는 Node(Code.exe)", () => {
  it("ELECTRON_RUN_AS_NODE 로 코어가 뜨고 initialize 가 된다", async () => {
    writeSettings("http://127.0.0.1:9/v1");
    const client = new CoreClient({
      serverPath: serverBundle,
      execPath: vscodeExe ?? "",
      env: coreEnv(process.env, { CODEAGENT_HOME: home }),
      projectRoot: project,
      trusted: true,
      host: { approve: () => Promise.resolve({ approved: false }) },
    });
    const started = Date.now();
    const info = await client.start();
    expect(info.protocolVersion).toBe(1);
    expect(Date.now() - started).toBeLessThan(15000);
    await client.stop();
  }, 30000);
});
