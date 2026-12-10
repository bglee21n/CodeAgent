import { spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { ProjectSession, agentDirs, type ApprovalRequest, type TaskEvent, type TaskResult } from "@codeagent/core";
import {
  ErrorCodes,
  Methods,
  PROTOCOL_VERSION,
  type ApprovalRequestParams,
  type ApprovalResponse,
  type ConfigChangedParams,
  type InitializeResult,
  type TaskEventParams,
  type TaskFinishedParams,
  type TaskStartResult,
  type RulesApplyResult,
  type AgentsMdInitResult,
  type ConfigDescribeResult,
  type ConfigValidateResult,
  type TemplateListResult,
  type TemplatePrepareResult,
} from "@codeagent/protocol";
import { createMessageConnection, ResponseError, StreamMessageReader, StreamMessageWriter, type MessageConnection } from "vscode-jsonrpc/node";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { delta, sse, startFakeServer, status, type FakeServer, type Handler } from "../../core/test/helpers/fake-server.js";
import { CoreServer } from "../src/server.js";

let home: string;
let project: string;
let saved: string | undefined;
let model: FakeServer | undefined;
const closers: Array<() => void> = [];

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-server-"));
  project = path.join(home, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.txt"), "hello\n");
  saved = process.env["CODEAGENT_HOME"];
  process.env["CODEAGENT_HOME"] = home;
});

afterEach(async () => {
  for (const close of closers.splice(0)) close();
  await model?.close();
  model = undefined;
  if (saved === undefined) delete process.env["CODEAGENT_HOME"];
  else process.env["CODEAGENT_HOME"] = saved;
  rmSync(home, { recursive: true, force: true });
});

function writeSettings(baseUrl: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(path.join(home, "config"), { recursive: true });
  writeFileSync(
    path.join(home, "config", "settings.json"),
    JSON.stringify({
      models: [{ id: "local-gemma", baseUrl, model: "fake", profile: "gemma-small", external: false, ...extra }],
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    }),
  );
}

const editCall = (from = "hello", to = "hi"): Handler =>
  sse(
    delta(
      { tool_calls: [{ index: 0, id: "c1", function: { name: "edit_file", arguments: JSON.stringify({ path: "a.txt", old_text: from, new_text: to }) } }] },
      "tool_calls",
    ),
  );
const say = (text: string): Handler => sse(delta({ content: text }, "stop"));

interface Client {
  conn: MessageConnection;
  server: CoreServer;
  events: TaskEventParams[];
  configChanges: ConfigChangedParams[];
  finished: (taskId: string) => Promise<TaskFinishedParams>;
}

/** 메모리 안의 스트림 한 쌍으로 서버와 확장(가짜)을 잇는다 */
function connect(setup: (conn: MessageConnection) => void = () => undefined, options: { watchIntervalMs?: number } = {}): Client {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const serverConn = createMessageConnection(new StreamMessageReader(toServer), new StreamMessageWriter(toClient));
  const conn = createMessageConnection(new StreamMessageReader(toClient), new StreamMessageWriter(toServer));
  const server = new CoreServer(serverConn, { dirs: agentDirs(), watchIntervalMs: options.watchIntervalMs ?? 50 });
  const events: TaskEventParams[] = [];
  const configChanges: ConfigChangedParams[] = [];
  const done = new Map<string, TaskFinishedParams>();
  const waiters = new Map<string, (f: TaskFinishedParams) => void>();
  conn.onNotification(Methods.taskEvent, (p: TaskEventParams) => void events.push(p));
  conn.onNotification(Methods.configChanged, (p: ConfigChangedParams) => void configChanges.push(p));
  conn.onNotification(Methods.taskFinished, (p: TaskFinishedParams) => {
    done.set(p.taskId, p);
    waiters.get(p.taskId)?.(p);
  });
  setup(conn);
  serverConn.listen();
  conn.listen();
  closers.push(() => {
    void server.dispose();
    conn.dispose();
    serverConn.dispose();
  });
  return {
    conn,
    server,
    events,
    configChanges,
    finished: (taskId) => {
      const already = done.get(taskId);
      return already !== undefined ? Promise.resolve(already) : new Promise((resolve) => waiters.set(taskId, resolve));
    },
  };
}

function initialize(client: Client, extra: Record<string, unknown> = {}): Promise<InitializeResult> {
  return client.conn.sendRequest(Methods.initialize, { protocolVersion: PROTOCOL_VERSION, projectRoot: project, trusted: true, ...extra });
}

async function errorOf(promise: Promise<unknown>): Promise<ResponseError<unknown>> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ResponseError) return error;
    throw error;
  }
  throw new Error("오류가 나지 않았습니다");
}

const types = (events: TaskEventParams[]): string[] => events.map((e) => e.event.type);

describe("코어 서버 규약 오류", () => {
  it("initialize 전 요청·규약 버전 불일치·잘못된 인자·두 번째 initialize", async () => {
    model = await startFakeServer(say("x"));
    writeSettings(model.url);
    const client = connect();
    expect((await errorOf(client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라" }))).code).toBe(ErrorCodes.notInitialized);
    expect((await errorOf(initialize(client, { protocolVersion: 999 }))).code).toBe(ErrorCodes.protocolMismatch);
    expect((await errorOf(initialize(client, { projectRoot: path.join(home, "없음") }))).code).toBe(ErrorCodes.invalidParams);
    const init = await initialize(client);
    expect(init.settings.models[0]).toMatchObject({ id: "local-gemma", model: "fake" });
    expect(init.trusted).toBe(true);
    expect((await errorOf(initialize(client))).code).toBe(ErrorCodes.invalidParams);
    expect((await errorOf(client.conn.sendRequest(Methods.taskStart, { goal: "" }))).code).toBe(ErrorCodes.invalidParams);
    expect((await errorOf(client.conn.sendRequest(Methods.taskStart, { goal: "x", model: "없는-모델" }))).code).toBe(ErrorCodes.settings);
    expect((await errorOf(client.conn.sendRequest(Methods.configSet, { model: "없는-모델" }))).code).toBe(ErrorCodes.settings);
    expect((await errorOf(client.conn.sendRequest(Methods.checkpointRestore, { id: "deadbeef" }))).code).toBe(ErrorCodes.notFound);
  });

  it("사용자 설정이 깨졌으면 initialize 가 설정 오류", async () => {
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(path.join(home, "config", "settings.json"), "{ 깨짐");
    const client = connect();
    expect((await errorOf(initialize(client))).code).toBe(ErrorCodes.settings);
  });
});

describe.runIf(process.platform === "win32")("코어 서버 작업", () => {
  it("자동 모드로 작업을 끝내고, 체크포인트로 되돌린다", async () => {
    model = await startFakeServer(say("1. a.txt 를 고친다"), editCall(), say("a.txt 를 고쳤습니다."));
    writeSettings(model.url);
    const client = connect();
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "hello 를 hi 로", mode: "auto" });
    expect(started).toMatchObject({ model: "local-gemma", mode: "auto" });
    const finished = await client.finished(started.taskId);
    expect(finished.result?.status).toBe("done");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hi\n");
    expect(client.events.every((e) => e.taskId === started.taskId)).toBe(true);
    expect(types(client.events)[0]).toBe("task_started");
    expect(types(client.events)).toContain("tool_result");
    expect(types(client.events).at(-1)).toBe("task_finished");

    const busyCheck = await client.conn.sendRequest(Methods.checkpointList, {});
    const start = (busyCheck as { checkpoints: Array<{ id: string; label: string }> }).checkpoints.find((c) => c.id === finished.result?.startCheckpoint);
    expect(start).toBeDefined();
    const diff: { diff: string } = await client.conn.sendRequest(Methods.checkpointDiff, { id: start?.id });
    expect(diff.diff).toContain("+hi");
    const numstat: { files?: Array<{ path: string; added: number; removed: number }> } = await client.conn.sendRequest(Methods.checkpointDiff, { id: start?.id, stat: true, numstat: true });
    expect(numstat.files).toEqual([{ path: "a.txt", added: 1, removed: 1, binary: false }]);
    const before: { exists: boolean; text: string } = await client.conn.sendRequest(Methods.checkpointFile, { id: start?.id, path: "a.txt" });
    expect(before).toMatchObject({ exists: true, text: "hello\n" });
    const absent: { exists: boolean } = await client.conn.sendRequest(Methods.checkpointFile, { id: start?.id, path: "없는.txt" });
    expect(absent.exists).toBe(false);
    expect((await errorOf(client.conn.sendRequest(Methods.checkpointFile, { id: start?.id, path: "../밖.txt" }))).code).toBe(ErrorCodes.invalidParams);

    const history: { tasks: Array<{ taskId: string; goal: string; status?: string; changedFiles: string[] }> } = await client.conn.sendRequest(Methods.taskHistory, {});
    expect(history.tasks[0]).toMatchObject({ taskId: started.taskId, goal: "hello 를 hi 로", status: "done", changedFiles: ["a.txt"] });
    const log: { events: Array<{ type: string }> } = await client.conn.sendRequest(Methods.taskLog, { taskId: started.taskId });
    expect(log.events[0]?.type).toBe("task_started");
    expect(log.events.some((e) => e.type === "model_delta")).toBe(false);
    expect((await errorOf(client.conn.sendRequest(Methods.taskLog, { taskId: "20990101-000000-zzzz" }))).code).toBe(ErrorCodes.notFound);

    const gone: { deleted: boolean } = await client.conn.sendRequest(Methods.taskDelete, { taskId: "20990101-000000-zzzz" });
    expect(gone.deleted).toBe(false);

    // 파일 하나만 되돌리기(UI 2단계) — 되돌리기 전 체크포인트를 남긴다
    const one: { action: string; safety: string } = await client.conn.sendRequest(Methods.checkpointRestoreFile, { id: start?.id, path: "a.txt" });
    expect(one.action).toBe("written");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");
    await client.conn.sendRequest(Methods.checkpointRestoreFile, { id: one.safety, path: "a.txt" });
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hi\n");
    expect((await errorOf(client.conn.sendRequest(Methods.checkpointRestoreFile, { id: start?.id, path: "../밖.txt" }))).code).toBe(ErrorCodes.invalidParams);

    const restored: { written: number } = await client.conn.sendRequest(Methods.checkpointRestore, { id: start?.id });
    expect(restored.written).toBe(1);
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");
  }, 60000);

  it("승인 모드: approval/request 에 거절로 답하면 바꾸지 않고 이유가 모델에 간다", async () => {
    model = await startFakeServer(editCall(), say("바꾸지 않았습니다."));
    writeSettings(model.url);
    const asked: ApprovalRequest[] = [];
    const client = connect((conn) =>
      conn.onRequest(Methods.approvalRequest, (p: ApprovalRequestParams): ApprovalResponse => {
        asked.push(p.request);
        return { approved: false, feedback: "싫어" };
      }),
    );
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", mode: "approve", plan: false });
    const finished = await client.finished(started.taskId);
    expect(finished.result?.status).toBe("done");
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({ tool: "edit_file", grade: "write", mode: "approve" });
    expect(asked[0]?.preview).toContain("+hi");
    // diff 편집기용 바뀌기 전·후 내용은 승인 요청에만 있고 task/event 에는 없다(M20)
    expect(asked[0]?.proposal).toEqual({ path: "a.txt", before: "hello\n", after: "hi\n", created: false });
    expect(JSON.stringify(client.events)).not.toContain('"proposal"');
    expect(client.events.find((e) => e.event.type === "tool_denied")?.event).toMatchObject({ by: "user", feedback: "싫어" });
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");
    expect(JSON.stringify(model.requests.at(-1)?.body)).toContain("싫어");
  }, 60000);

  it("승인 모드: approval/request 에 승인으로 답하면 체크포인트를 남기고 제안 내용대로 파일이 바뀐다", async () => {
    model = await startFakeServer(editCall(), say("고쳤습니다."));
    writeSettings(model.url);
    const asked: ApprovalRequest[] = [];
    const client = connect((conn) =>
      conn.onRequest(Methods.approvalRequest, (p: ApprovalRequestParams): ApprovalResponse => {
        asked.push(p.request);
        return { approved: true };
      }),
    );
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", mode: "approve", plan: false });
    const finished = await client.finished(started.taskId);
    expect(finished.result?.status).toBe("done");
    const written = readFileSync(path.join(project, "a.txt"), "utf8");
    expect(written).toBe("hi\n");
    expect(asked[0]?.proposal?.after).toBe(written);
    expect(finished.result?.startCheckpoint).toBeDefined();
    const before: { exists: boolean; text: string } = await client.conn.sendRequest(Methods.checkpointFile, { id: finished.result?.startCheckpoint, path: "a.txt" });
    expect(before).toMatchObject({ exists: true, text: "hello\n" });
  }, 60000);

  it("승인을 기다리는 동안 config/set 으로 자동 모드로 바꾸면 묻기를 거두고 진행한다", async () => {
    model = await startFakeServer(editCall(), say("고쳤습니다."));
    writeSettings(model.url);
    let cancelled = false;
    const client = connect((conn) =>
      conn.onRequest(
        Methods.approvalRequest,
        (_p: ApprovalRequestParams, token) =>
          new Promise<ApprovalResponse>((resolve) => {
            token.onCancellationRequested(() => {
              cancelled = true;
              resolve({ approved: false });
            });
          }),
      ),
    );
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", mode: "approve", plan: false });
    while (!client.events.some((e) => e.event.type === "policy")) await new Promise((r) => setTimeout(r, 20));
    const set: { selection: { mode?: string }; deferred: string[] } = await client.conn.sendRequest(Methods.configSet, { mode: "auto", reasoning: "low" });
    expect(set.selection.mode).toBe("auto");
    expect(set.deferred).toEqual([]);
    const finished = await client.finished(started.taskId);
    expect(finished.result?.status).toBe("done");
    expect(cancelled).toBe(true);
    // 추론 강도도 진행 중 작업의 다음 모델 호출부터(M21)
    expect(model.requests.at(-1)?.body["reasoning_effort"]).toBe("low");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hi\n");
  }, 60000);

  it("task/cancel 로 승인 대기 중인 작업을 멈춘다, 진행 중에는 두 번째 작업을 거부한다", async () => {
    model = await startFakeServer(editCall(), say("x"));
    writeSettings(model.url);
    const client = connect((conn) => conn.onRequest(Methods.approvalRequest, () => new Promise<ApprovalResponse>(() => undefined)));
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", mode: "approve", plan: false });
    expect((await errorOf(client.conn.sendRequest(Methods.taskStart, { goal: "또" }))).code).toBe(ErrorCodes.busy);
    while (!client.events.some((e) => e.event.type === "policy")) await new Promise((r) => setTimeout(r, 20));
    expect((await errorOf(client.conn.sendRequest(Methods.checkpointRestore, { id: "deadbeef" }))).code).toBe(ErrorCodes.busy);
    await client.conn.sendNotification(Methods.taskCancel, { taskId: started.taskId });
    const finished = await client.finished(started.taskId);
    expect(finished.result?.status).toBe("cancelled");
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");
  }, 60000);

  it("신뢰하지 않은 폴더: 읽기 전용이고 되돌리기도 거부한다", async () => {
    model = await startFakeServer(editCall(), say("못 바꿨습니다."));
    writeSettings(model.url);
    const client = connect();
    const init = await initialize(client, { trusted: false });
    expect(init.trusted).toBe(false);
    // 자동 모드는 고를 수 없다 — 화면 목록에도 없고, 코어가 요청을 다시 확인한다(M21)
    expect(init.settings.allowedModes).toEqual(["approve"]);
    expect((await errorOf(client.conn.sendRequest(Methods.configSet, { mode: "auto" }))).code).toBe(ErrorCodes.settings);
    expect((await errorOf(client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", mode: "auto", plan: false }))).code).toBe(ErrorCodes.settings);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", plan: false });
    await client.finished(started.taskId);
    expect(client.events.find((e) => e.event.type === "tool_denied")?.event).toMatchObject({ by: "policy" });
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");
    expect((await errorOf(client.conn.sendRequest(Methods.checkpointRestore, { id: "deadbeef" }))).code).toBe(ErrorCodes.readOnly);
  }, 60000);

  it("secret/get 으로 받은 토큰을 쓰고, 로그·이벤트에 남기지 않는다", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url, { secret: "gw" });
    const token = "tok-server-secret-1234567890";
    const askedNames: string[][] = [];
    const client = connect((conn) =>
      conn.onRequest(Methods.secretGet, (p: { names: string[] }) => {
        askedNames.push(p.names);
        return { values: { gw: token } };
      }),
    );
    await initialize(client, { capabilities: { secrets: true } });
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "말해라", plan: false });
    await client.finished(started.taskId);
    expect(askedNames[0]).toEqual(["gw"]);
    expect(model.requests[0]?.headers.authorization).toBe(`Bearer ${token}`);
    expect(JSON.stringify(client.events)).not.toContain(token);
    const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((d) => d.isFile());
    for (const f of files) expect(readFileSync(path.join(f.parentPath, f.name), "utf8")).not.toContain(token);
  }, 60000);

  it("확장이 비밀값을 주지 않으면 모델 연결 설정 오류", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url, { secret: "gw" });
    const client = connect((conn) => conn.onRequest(Methods.secretGet, () => ({ values: { gw: null } })));
    await initialize(client, { capabilities: { secrets: true } });
    expect((await errorOf(client.conn.sendRequest(Methods.taskStart, { goal: "말해라" }))).code).toBe(ErrorCodes.settings);
  });

  it("작업 중 config/set 으로 모델·추론 강도를 바꾸면 다음 모델 호출부터 새 모델로 보낸다", async () => {
    model = await startFakeServer(editCall(), say("고쳤습니다."));
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(
      path.join(home, "config", "settings.json"),
      JSON.stringify({
        models: [
          { id: "local-gemma", baseUrl: model.url, model: "fake", profile: "gemma-small", external: false },
          { id: "second", baseUrl: model.url, model: "fake-2", profile: "gemma-small", external: false },
        ],
        retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
      }),
    );
    const client: Client = connect((conn) =>
      conn.onRequest(Methods.approvalRequest, async (): Promise<ApprovalResponse> => {
        // 승인 화면이 떠 있는 동안 상태바에서 바꾼다
        const set: { selection: { model?: string; reasoning?: string }; deferred: string[] } = await conn.sendRequest(Methods.configSet, { model: "second", reasoning: "high" });
        expect(set).toEqual({ selection: { model: "second", reasoning: "high" }, deferred: [] });
        return { approved: true };
      }),
    );
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", mode: "approve", plan: false });
    const finished = await client.finished(started.taskId);
    expect(finished.result?.status).toBe("done");
    expect(model.requests.map((r) => r.body["model"])).toEqual(["fake", "fake-2"]);
    expect(model.requests[1]?.body["reasoning_effort"]).toBe("high");
    expect(client.events.find((e) => e.event.type === "model_changed")?.event).toMatchObject({ model: "second (fake-2)", reasoning: "high" });
    expect((await errorOf(client.conn.sendRequest(Methods.configSet, { reasoning: "extreme" }))).code).toBe(ErrorCodes.invalidParams);
  }, 60000);

  it("워크스페이스가 좁힌 범위(모델 목록·자동 모드 막기) 밖의 값은 목록에 없고 코어가 거부한다", async () => {
    model = await startFakeServer(say("끝"));
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(
      path.join(home, "config", "settings.json"),
      JSON.stringify({
        models: [
          { id: "local-gemma", baseUrl: model.url, model: "fake", profile: "gemma-small", external: false },
          { id: "second", baseUrl: model.url, model: "fake-2", profile: "gemma-small", external: false },
        ],
        policy: { defaultMode: "auto" },
      }),
    );
    mkdirSync(path.join(project, ".vscode"));
    writeFileSync(path.join(project, ".vscode", "settings.json"), JSON.stringify({ "codeagent.allowedModels": ["second"], "codeagent.policy.allowAuto": false }));
    const client = connect();
    const init = await initialize(client);
    expect(init.settings.models.map((m) => m.id)).toEqual(["second"]);
    expect(init.settings.defaultModel).toBe("second");
    expect(init.settings.allowedModes).toEqual(["approve"]);
    expect(init.settings.defaultMode).toBe("approve");
    expect((await errorOf(client.conn.sendRequest(Methods.configSet, { model: "local-gemma" }))).code).toBe(ErrorCodes.settings);
    expect((await errorOf(client.conn.sendRequest(Methods.configSet, { mode: "auto" }))).code).toBe(ErrorCodes.settings);
    expect((await errorOf(client.conn.sendRequest(Methods.taskStart, { goal: "말해라", mode: "auto" }))).code).toBe(ErrorCodes.settings);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "말해라", plan: false });
    expect(started).toMatchObject({ model: "second", mode: "approve" });
    await client.finished(started.taskId);
  }, 60000);

  it("queue/status: 가짜 게이트웨이면 순번 현황을 돌려준다", async () => {
    const gateway = createServer((req, res) => {
      if (req.method === "GET" && req.url === "/v1/queue") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ user: "kim", waiting: 3, running: 4, concurrency: 4, mine: [{ position: 2, ahead: 1 }] }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    closers.push(() => gateway.close());
    const { port } = gateway.address() as AddressInfo;
    writeSettings(`http://127.0.0.1:${port}/v1`);
    const client = connect();
    await initialize(client);
    const status: { kind: string; lines: string[] } = await client.conn.sendRequest(Methods.queueStatus, {});
    expect(status.kind).toBe("gateway");
    expect(status.lines.join("\n")).toContain("3");
  });

  it("queue/status: 게이트웨이가 아니면 not_gateway", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url);
    const client = connect();
    await initialize(client);
    const status: { kind: string } = await client.conn.sendRequest(Methods.queueStatus, {});
    expect(status.kind).toBe("not_gateway");
  });

  it("사용자 설정 파일이 바뀌면 config/changed 를 보낸다", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url);
    const client = connect(undefined, { watchIntervalMs: 30 });
    await initialize(client);
    await new Promise((r) => setTimeout(r, 100));
    writeSettings(model.url, { label: "바뀐 이름" });
    const deadline = Date.now() + 5000;
    while (client.configChanges.length === 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 30));
    expect(client.configChanges.at(-1)?.settings.models[0]?.label).toBe("바뀐 이름");
  });

  it("CLI 와 같은 순서의 이벤트를 보낸다(PRD 15.1)", async () => {
    const script = (): Handler[] => [say("1. a.txt 를 고친다"), editCall(), say("고쳤습니다.")];
    // CLI 와 같은 조립(ProjectSession 을 직접)
    model = await startFakeServer(...script());
    writeSettings(model.url);
    const direct: TaskEvent[] = [];
    const session = new ProjectSession({ projectRoot: project, trusted: true, approver: () => Promise.resolve({ approved: true }), watch: false });
    let result: TaskResult;
    try {
      result = await session.run(session.prepare({ goal: "고쳐라", mode: "auto" }, (e) => direct.push(e)));
    } finally {
      session.close();
    }
    expect(result.status).toBe("done");
    await model.close();

    writeFileSync(path.join(project, "a.txt"), "hello\n");
    model = await startFakeServer(...script());
    writeSettings(model.url);
    const client = connect();
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", mode: "auto" });
    await client.finished(started.taskId);
    expect(types(client.events)).toEqual(direct.map((e) => e.type));
  }, 60000);
});

/** 순번 경로만 있는 가짜 게이트웨이(토큰 tok-good 만 받는다) */
async function fakeGateway(): Promise<string> {
  const gateway = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/v1/queue") {
      if (req.headers.authorization !== "Bearer tok-good-1234567890") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "토큰이 없거나 틀렸습니다" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ user: "kim", waiting: 0, running: 1, concurrency: 4, mine: [] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
  closers.push(() => gateway.close());
  return `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/v1`;
}

describe.runIf(process.platform === "win32")("규칙 후보(M30)", () => {
  const rulesJson = (rule = "커밋 메시지는 한국어로 쓴다"): Handler =>
    say(JSON.stringify({ rules: [{ sentence: 1, rule, scope: "common", heading: "공통 규칙", conflict: "" }] }));

  async function candidatesOf(client: Client, taskId: string): Promise<Extract<TaskEventParams["event"], { type: "rule_candidates" }>> {
    for (let i = 0; i < 200; i++) {
      const found = client.events.find((e) => e.taskId === taskId && e.event.type === "rule_candidates");
      if (found !== undefined) return found.event as Extract<TaskEventParams["event"], { type: "rule_candidates" }>;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error("rule_candidates 가 오지 않았습니다");
  }

  it("작업이 끝난 뒤 후보를 알리고, rules/apply 는 diff 승인을 거쳐 쓴다", async () => {
    model = await startFakeServer(say("1. 본다"), say("끝"), rulesJson());
    writeSettings(model.url);
    const asked: ApprovalRequest[] = [];
    const client = connect((conn) =>
      conn.onRequest(Methods.approvalRequest, (p: ApprovalRequestParams): ApprovalResponse => {
        asked.push(p.request);
        return { approved: true };
      }),
    );
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "a.txt 를 봐라. 앞으로 커밋 메시지는 한국어로 써라.", mode: "auto" });
    await client.finished(started.taskId);
    const event = await candidatesOf(client, started.taskId);
    // task/finished 다음에 온다
    expect(types(client.events).indexOf("task_finished")).toBeLessThan(types(client.events).indexOf("rule_candidates"));
    expect(event.candidates).toHaveLength(1);
    expect(event.candidates[0]).toMatchObject({ rule: "커밋 메시지는 한국어로 쓴다", file: "AGENTS.md", common: true, newFile: true });
    // 규칙 모델 호출에는 지시문의 걸린 문장만 간다
    const ruleRequest = JSON.stringify(model.requests.at(-1)?.body);
    expect(ruleRequest).toContain("1. 앞으로 커밋 메시지는 한국어로 써라.");
    expect(ruleRequest).not.toContain("a.txt 를 봐라");
    const id = event.candidates[0]?.id ?? "";
    const applied: RulesApplyResult = await client.conn.sendRequest(Methods.rulesApply, { taskId: started.taskId, candidateId: id });
    expect(applied.status).toBe("applied");
    expect(asked[0]).toMatchObject({ tool: "write_file", grade: "write_protected" });
    expect(readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe("## 공통 규칙\n\n- 커밋 메시지는 한국어로 쓴다\n");
    expect(applied.checkpoint).toBeDefined();
    expect((await errorOf(client.conn.sendRequest(Methods.rulesApply, { taskId: started.taskId, candidateId: id }))).code).toBe(ErrorCodes.invalidParams);
  }, 60000);

  it("거르기 표현이 없으면 규칙 모델 호출도 이벤트도 없다, 버리기", async () => {
    model = await startFakeServer(say("1. 본다"), say("끝"), rulesJson());
    writeSettings(model.url);
    const client = connect();
    await initialize(client);
    const plain: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "a.txt 를 봐라", mode: "auto" });
    await client.finished(plain.taskId);
    await new Promise((r) => setTimeout(r, 100));
    expect(model.requests).toHaveLength(2);
    expect(types(client.events)).not.toContain("rule_candidates");
    const ruled: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "항상 테스트를 돌려라", mode: "auto" });
    const event = await candidatesOf(client, ruled.taskId);
    await client.conn.sendRequest(Methods.rulesDismiss, { taskId: ruled.taskId, candidateId: event.candidates[0]?.id });
    expect((await errorOf(client.conn.sendRequest(Methods.rulesApply, { taskId: ruled.taskId, candidateId: event.candidates[0]?.id }))).code).toBe(ErrorCodes.invalidParams);
    expect(existsSync(path.join(project, "AGENTS.md"))).toBe(false);
  }, 60000);

  it("사용자 범위 autoApplyAdditions: 충돌 없는 추가는 승인 없이 쓰고 applied 로 보고, 공통 규칙은 후보로 남는다", async () => {
    model = await startFakeServer(
      say("1. 본다"),
      say("끝"),
      say(JSON.stringify({ rules: [{ sentence: 1, rule: "탭으로 들여 쓴다", scope: ".", heading: "코딩 규칙" }, { sentence: 1, rule: "로그를 남기지 않는다", scope: "common", heading: "코딩 규칙" }] })),
    );
    writeSettings(model.url);
    const settingsFile = path.join(home, "config", "settings.json");
    writeFileSync(settingsFile, JSON.stringify({ ...JSON.parse(readFileSync(settingsFile, "utf8")), agentsMd: { autoApplyAdditions: true } }));
    const asked: ApprovalRequest[] = [];
    const client = connect((conn) =>
      conn.onRequest(Methods.approvalRequest, (p: ApprovalRequestParams): ApprovalResponse => {
        asked.push(p.request);
        return { approved: false };
      }),
    );
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "앞으로 탭을 쓰고 로그를 남기지 마", mode: "auto" });
    const event = await candidatesOf(client, started.taskId);
    expect(event.applied.map((a) => [a.rule, a.status, a.file])).toEqual([["탭으로 들여 쓴다", "applied", "AGENTS.md"]]);
    expect(event.applied[0]?.diff).toContain("+- 탭으로 들여 쓴다");
    expect(event.candidates.map((c) => c.rule)).toEqual(["로그를 남기지 않는다"]);
    expect(asked).toHaveLength(0);
    expect(readFileSync(path.join(project, "AGENTS.md"), "utf8")).toBe("## 코딩 규칙\n\n- 탭으로 들여 쓴다\n");
  }, 60000);
});

describe.runIf(process.platform === "win32")("모델 서버 장애 일시 정지(PRD 7.7)", () => {
  it("modelPause 능력이면 task/modelPaused 로 묻고, 다시 시도하면 이어 간다. 능력이 없으면 failed", async () => {
    model = await startFakeServer(say("1. 답한다"), status(503, "busy"), say("끝났습니다."));
    writeSettings(model.url);
    const asked: { code: string; pause: number }[] = [];
    const client = connect((conn) =>
      conn.onRequest(Methods.taskModelPaused, (p: { code: string; pause: number }) => {
        asked.push({ code: p.code, pause: p.pause });
        return { resume: true };
      }),
    );
    await initialize(client, { capabilities: { modelPause: true } });
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "답하라", mode: "auto" });
    const done = await client.finished(started.taskId);
    expect(done.result?.status).toBe("done");
    expect(asked).toEqual([{ code: "http", pause: 1 }]);
    expect(client.events.some((e) => e.event.type === "model_paused")).toBe(true);

    await model.close();
    model = await startFakeServer(say("1. 답한다"), status(503, "busy"));
    writeSettings(model.url);
    const plain = connect();
    await initialize(plain);
    const second: TaskStartResult = await plain.conn.sendRequest(Methods.taskStart, { goal: "답하라", mode: "auto" });
    expect((await plain.finished(second.taskId)).result?.status).toBe("failed");
  }, 60000);

  it("상용 모델(M32): 허용 전에는 목록에 없고 고를 수 없다. 허용 뒤 처음 보낼 때 task/externalConsent 로 묻고, 거절·능력 없음이면 보내지 않는다", async () => {
    model = await startFakeServer(say("끝났습니다."), say("또 끝났습니다."));
    const writeExternal = (commercial: Record<string, unknown>): void => {
      mkdirSync(path.join(home, "config"), { recursive: true });
      writeFileSync(
        path.join(home, "config", "settings.json"),
        JSON.stringify({
          models: [
            { id: "local-gemma", baseUrl: model?.url, model: "fake", profile: "gemma-small", external: false },
            { id: "cloud", baseUrl: model?.url, model: "big", profile: "gemma-small", external: true },
          ],
          retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
          commercial,
        }),
      );
    };
    writeExternal({ enabled: true, projects: [] });
    const blocked = connect();
    const init = await initialize(blocked, { capabilities: { externalConsent: true } });
    expect(init.settings.models.map((m) => m.id)).toEqual(["local-gemma"]);
    expect((await errorOf(blocked.conn.sendRequest(Methods.configSet, { model: "cloud" }))).message).toContain("허용 목록에 없습니다");
    expect((await errorOf(blocked.conn.sendRequest(Methods.taskStart, { goal: "답하라", model: "cloud" }))).code).toBe(ErrorCodes.settings);

    writeExternal({ enabled: true, projects: [project] });
    // 확장이 물을 수 없으면(능력 없음) 보내지 않는다
    const noAsk = connect();
    await initialize(noAsk);
    const refused: TaskStartResult = await noAsk.conn.sendRequest(Methods.taskStart, { goal: "답하라", model: "cloud", plan: false, mode: "auto" });
    expect((await noAsk.finished(refused.taskId)).error).toContain("확인이 필요한데");
    // 거절
    const asked: string[] = [];
    let answer = false;
    const client = connect((conn) =>
      conn.onRequest(Methods.taskExternalConsent, (p: { modelId: string; provider: string; redaction: boolean }) => {
        asked.push(`${p.modelId}@${p.provider}:${String(p.redaction)}`);
        return { allow: answer };
      }),
    );
    await initialize(client, { capabilities: { externalConsent: true } });
    const declined: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "답하라", model: "cloud", plan: false, mode: "auto" });
    expect((await client.finished(declined.taskId)).error).toContain("확인하지 않아");
    expect(model.requests).toHaveLength(0);
    // 허용 — 보내고, 같은 프로젝트·공급자는 다시 묻지 않는다
    answer = true;
    const first: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "답하라", model: "cloud", plan: false, mode: "auto" });
    expect((await client.finished(first.taskId)).result?.status).toBe("done");
    const again: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "답하라", model: "cloud", plan: false, mode: "auto" });
    expect((await client.finished(again.taskId)).result?.status).toBe("done");
    expect(asked).toEqual([`cloud@${new URL(model.url).origin}:true`, `cloud@${new URL(model.url).origin}:true`]);
    expect(model.requests).toHaveLength(2);
  }, 60000);

  it("상용 모델(M32): 작업 중 사용자 설정이 상용 모델을 끄면 더 보내지 않고 작업을 멈춘다", async () => {
    model = await startFakeServer(editCall(), say("끝났습니다."));
    const settingsPath = path.join(home, "config", "settings.json");
    const write = (enabled: boolean): void => {
      mkdirSync(path.join(home, "config"), { recursive: true });
      writeFileSync(
        settingsPath,
        JSON.stringify({
          models: [
            { id: "local-gemma", baseUrl: model?.url, model: "fake", profile: "gemma-small", external: false },
            { id: "cloud", baseUrl: model?.url, model: "big", profile: "gemma-small", external: true },
          ],
          retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
          commercial: { enabled, projects: [project] },
        }),
      );
    };
    write(true);
    const client: Client = connect((conn) => {
      conn.onRequest(Methods.taskExternalConsent, () => ({ allow: true }));
      conn.onRequest(Methods.approvalRequest, async (): Promise<ApprovalResponse> => {
        const before = client.configChanges.length;
        write(false);
        for (let i = 0; i < 100 && client.configChanges.length === before; i++) await new Promise((r) => setTimeout(r, 20));
        return { approved: true };
      });
    });
    await initialize(client, { capabilities: { externalConsent: true } });
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "고쳐라", model: "cloud", plan: false, mode: "approve" });
    const done = await client.finished(started.taskId);
    expect(done.result?.status).toBe("cancelled");
    expect(model.requests).toHaveLength(1);
    expect(client.configChanges.at(-1)?.settings.models.map((m) => m.id)).toEqual(["local-gemma"]);
  }, 60000);
});

describe.runIf(process.platform === "win32")("사용자 동시 편집(M23)", () => {
  const editorHost = (dirty: string[], choice: "saved" | "cancel", log: string[]) => (conn: MessageConnection): void => {
    let saved = false;
    conn.onRequest(Methods.editorDirtyFiles, (p: { paths: string[] }) => {
      log.push(`dirty:${p.paths.join(",")}`);
      return { dirty: saved ? [] : p.paths.filter((x) => dirty.includes(x)) };
    });
    conn.onRequest(Methods.editorConfirmOverwrite, (p: { paths: string[] }) => {
      log.push(`confirm:${p.paths.join(",")}`);
      saved = choice === "saved";
      return { choice };
    });
  };

  it("수정 중 파일: 취소하면 쓰지 않는다", async () => {
    model = await startFakeServer(say("1. a.txt 를 고친다"), editCall(), say("두었습니다."));
    writeSettings(model.url);
    const log: string[] = [];
    const client = connect(editorHost(["a.txt"], "cancel", log));
    await initialize(client, { capabilities: { editor: true } });
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "hello 를 hi 로", mode: "auto" });
    await client.finished(started.taskId);
    expect(log).toEqual(["dirty:a.txt", "confirm:a.txt"]);
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hello\n");
  }, 60000);

  it("수정 중 파일: 저장 후 진행이면 다시 확인하고 쓴다", async () => {
    model = await startFakeServer(say("1. a.txt 를 고친다"), editCall(), say("고쳤습니다."));
    writeSettings(model.url);
    const log: string[] = [];
    const client = connect(editorHost(["a.txt"], "saved", log));
    await initialize(client, { capabilities: { editor: true } });
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "hello 를 hi 로", mode: "auto" });
    await client.finished(started.taskId);
    expect(log).toEqual(["dirty:a.txt", "confirm:a.txt", "dirty:a.txt"]);
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hi\n");
  }, 60000);

  it("editor 능력이 없으면(CLI 와 같다) 묻지 않는다", async () => {
    model = await startFakeServer(say("1. a.txt 를 고친다"), editCall(), say("고쳤습니다."));
    writeSettings(model.url);
    const log: string[] = [];
    const client = connect(editorHost(["a.txt"], "cancel", log));
    await initialize(client);
    const started: TaskStartResult = await client.conn.sendRequest(Methods.taskStart, { goal: "hello 를 hi 로", mode: "auto" });
    await client.finished(started.taskId);
    expect(log).toEqual([]);
    expect(readFileSync(path.join(project, "a.txt"), "utf8")).toBe("hi\n");
  }, 60000);
});

describe("설정 화면·로그인·템플릿(M22)", () => {
  it("config/modelAdd·modelList·modelRemove(M34): 사용자 설정에 등록하고, 허용 전 외부 모델은 목록(허용 정책 전)에만 있다. auth/check 는 외부 공급자에 보내지 않는다", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url);
    const client = connect();
    await initialize(client);
    const added: { id: string; profile: string; external: boolean; secret?: string } = await client.conn.sendRequest(Methods.configModelAdd, {
      id: "claude",
      api: "anthropic",
      baseUrl: "https://api.example.com/v1",
      model: "claude-x",
    });
    expect(added).toEqual({ id: "claude", profile: "commercial-anthropic", external: true, secret: "claude" });
    const listed: { models: Array<{ id: string; api: string }> } = await client.conn.sendRequest(Methods.configModelList, {});
    expect(listed.models.map((m) => `${m.id}:${m.api}`)).toEqual(["local-gemma:openai", "claude:anthropic"]);
    expect((await errorOf(client.conn.sendRequest(Methods.configModelAdd, { id: "claude", api: "openai", baseUrl: "https://x.example/v1", model: "m" }))).code).toBe(ErrorCodes.settings);
    // 허용 정책 전: 세션 모델 목록에는 없다
    expect((await errorOf(client.conn.sendRequest(Methods.configSet, { model: "claude" }))).message).toContain("상용 모델이 꺼져 있습니다");
    const removed: { id: string; secret?: string; secretInUse: boolean } = await client.conn.sendRequest(Methods.configModelRemove, { id: "claude" });
    expect(removed).toMatchObject({ id: "claude", secret: "claude", secretInUse: false });
    expect(model.requests).toHaveLength(0);
  });

  it("config/describe·validate·update: 워크스페이스에서 넓히는 값은 막고, 사용자 범위는 파일에 쓴다", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url);
    const client = connect();
    await initialize(client);
    const described: ConfigDescribeResult = await client.conn.sendRequest(Methods.configDescribe, {});
    expect(described.trusted).toBe(true);
    expect(described.fields.find((f) => f.key === "files.maxReadLines")).toMatchObject({ source: "default", workspaceEditable: true });
    const wide: ConfigValidateResult = await client.conn.sendRequest(Methods.configValidate, { scope: "workspace", key: "files.maxReadLines", value: 999999 });
    expect(wide.ok).toBe(false);
    const auto: ConfigValidateResult = await client.conn.sendRequest(Methods.configValidate, { scope: "workspace", key: "policy.defaultMode", value: "auto" });
    expect(auto.ok).toBe(false);
    // 사용자 범위 쓰기 → 유효 설정에 반영
    await client.conn.sendRequest(Methods.configUpdate, { scope: "user", key: "files.maxReadLines", value: 777 });
    const settings = JSON.parse(readFileSync(path.join(home, "config", "settings.json"), "utf8")) as { files: { maxReadLines: number }; models: unknown[] };
    expect(settings.files.maxReadLines).toBe(777);
    expect(settings.models).toHaveLength(1);
    const again: ConfigDescribeResult = await client.conn.sendRequest(Methods.configDescribe, {});
    expect(again.fields.find((f) => f.key === "files.maxReadLines")).toMatchObject({ value: 777, source: "user" });
    expect((await errorOf(client.conn.sendRequest(Methods.configUpdate, { scope: "user", key: "files.maxReadLines", value: "많이" }))).code).toBe(ErrorCodes.settings);
    expect((await errorOf(client.conn.sendRequest(Methods.configUpdate, { scope: "workspace", key: "files.maxReadLines", value: 1 }))).code).toBe(ErrorCodes.invalidParams);
  });

  it("신뢰하지 않은 폴더는 워크스페이스 범위 검증을 거부한다", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url);
    const client = connect();
    await initialize(client, { trusted: false });
    const check: ConfigValidateResult = await client.conn.sendRequest(Methods.configValidate, { scope: "workspace", key: "files.maxReadLines", value: 10 });
    expect(check.ok).toBe(false);
    expect((await errorOf(client.conn.sendRequest(Methods.agentsMdInit, {}))).code).toBe(ErrorCodes.readOnly);
  });

  it("auth/check: 받은 토큰으로 게이트웨이를 확인하고, 토큰을 어디에도 남기지 않는다", async () => {
    writeSettings(await fakeGateway(), { secret: "gw" });
    const client = connect((conn) => conn.onRequest(Methods.secretGet, () => ({ values: { gw: null } })));
    await initialize(client, { capabilities: { secrets: true } });
    const good: { kind: string } = await client.conn.sendRequest(Methods.authCheck, { model: "local-gemma", token: "tok-good-1234567890" });
    expect(good.kind).toBe("gateway");
    const bad: { kind: string } = await client.conn.sendRequest(Methods.authCheck, { model: "local-gemma", token: "tok-bad-1234567890" });
    expect(bad.kind).toBe("unauthorized");
    const files = readdirSync(home, { recursive: true, withFileTypes: true }).filter((d) => d.isFile());
    for (const f of files) expect(readFileSync(path.join(f.parentPath, f.name), "utf8")).not.toContain("tok-good");
  });

  it("template/list·prepare: 사용자 템플릿 파일을 내장 템플릿으로 만든다", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url);
    const client = connect();
    await initialize(client);
    const list: TemplateListResult = await client.conn.sendRequest(Methods.templateList, {});
    expect(list.templates.map((t) => t.name)).toContain("root");
    expect(list.templates.every((t) => !t.overridden)).toBe(true);
    const prepared: TemplatePrepareResult = await client.conn.sendRequest(Methods.templatePrepare, { name: "python" });
    expect(prepared.created).toBe(true);
    expect(readFileSync(prepared.file, "utf8")).toContain("{{title}}");
    const again: TemplatePrepareResult = await client.conn.sendRequest(Methods.templatePrepare, { name: "python" });
    expect(again.created).toBe(false);
    expect((await errorOf(client.conn.sendRequest(Methods.templatePrepare, { name: "../x" }))).code).toBe(ErrorCodes.invalidParams);
    // 넥사크로 패턴(M29): 같은 목록 요청에 실리고, kind 로 사용자 파일을 준비한다
    expect(list.patterns?.find((p) => p.name === "transaction")).toMatchObject({ overridden: false });
    const pattern: TemplatePrepareResult = await client.conn.sendRequest(Methods.templatePrepare, { name: "transaction", kind: "nexacro-pattern" });
    expect(pattern.created).toBe(true);
    expect(path.basename(path.dirname(pattern.file)) + "/" + path.basename(pattern.file)).toBe("nexacro-patterns/transaction.md");
    expect(readFileSync(pattern.file, "utf8")).toContain("this.transaction(");
    const list2: TemplateListResult = await client.conn.sendRequest(Methods.templateList, {});
    expect(list2.patterns?.find((p) => p.name === "transaction")?.overridden).toBe(true);
    expect((await errorOf(client.conn.sendRequest(Methods.templatePrepare, { name: "../x", kind: "nexacro-pattern" }))).code).toBe(ErrorCodes.invalidParams);
  });

  it("agentsMd/init: 파일마다 approval/request(제안 내용 포함)로 묻고 승인한 것만 쓴다", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url);
    mkdirSync(path.join(project, "web"));
    writeFileSync(path.join(project, "web", "package.json"), JSON.stringify({ name: "web", scripts: { test: "vitest" } }));
    const asked: ApprovalRequest[] = [];
    const client = connect((conn) =>
      conn.onRequest(Methods.approvalRequest, (p: ApprovalRequestParams): ApprovalResponse => {
        asked.push(p.request);
        return { approved: p.request.proposal?.path === "AGENTS.md" };
      }),
    );
    await initialize(client);
    const result: AgentsMdInitResult = await client.conn.sendRequest(Methods.agentsMdInit, {});
    expect(result.drafts).toBe(2);
    expect(result.written).toEqual(["AGENTS.md"]);
    expect(result.skipped).toEqual(["web/AGENTS.md"]);
    expect(asked.every((r) => r.proposal?.created === true)).toBe(true);
    expect(existsSync(path.join(project, "AGENTS.md"))).toBe(true);
    expect(existsSync(path.join(project, "web", "AGENTS.md"))).toBe(false);
  });
});

const serverMain = fileURLToPath(new URL("../dist/main.js", import.meta.url));

describe.runIf(existsSync(serverMain))("codeagent-server 프로세스(빌드본)", () => {
  it("stdout 에는 규약 메시지만 쓰고, shutdown 하면 끝난다", async () => {
    model = await startFakeServer(say("끝"));
    writeSettings(model.url);
    const child = spawn(process.execPath, [serverMain], { stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, CODEAGENT_HOME: home } });
    const raw: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => raw.push(b));
    const exited = new Promise<number | null>((resolve) => child.on("exit", (code) => resolve(code)));
    const conn = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    conn.listen();
    closers.push(() => {
      conn.dispose();
      child.kill();
    });
    const init: InitializeResult = await conn.sendRequest(Methods.initialize, { protocolVersion: PROTOCOL_VERSION, projectRoot: project, trusted: true });
    expect(init.protocolVersion).toBe(PROTOCOL_VERSION);
    await conn.sendRequest(Methods.shutdown);
    expect(await exited).toBe(0);

    // 모든 바이트가 Content-Length 틀 + JSON-RPC 본문이어야 한다
    let rest = Buffer.concat(raw);
    let messages = 0;
    while (rest.length > 0) {
      const headerEnd = rest.indexOf("\r\n\r\n");
      expect(headerEnd).toBeGreaterThan(0);
      const match = /^Content-Length: (\d+)$/im.exec(rest.subarray(0, headerEnd).toString("ascii"));
      expect(match).not.toBeNull();
      const length = Number(match?.[1]);
      const body = JSON.parse(rest.subarray(headerEnd + 4, headerEnd + 4 + length).toString("utf8")) as { jsonrpc: string };
      expect(body.jsonrpc).toBe("2.0");
      rest = rest.subarray(headerEnd + 4 + length);
      messages++;
    }
    expect(messages).toBeGreaterThanOrEqual(2);
  }, 30000);
});

describe.runIf(process.platform === "win32")("인라인 편집(UI 채팅 3단계)", () => {
  it("고른 줄 + 지시 → 모델 한 번 → 바꿀 줄. .agentignore 대상은 모델에 보내지 않는다", async () => {
    model = await startFakeServer(say(["고쳤습니다:", "```text", "HELLO", "```"].join(String.fromCharCode(10))));
    writeSettings(model.url);
    writeFileSync(path.join(project, ".env"), "SECRET=1\n");
    const client = connect();
    await initialize(client);
    const result: { replacement: string; model: string } = await client.conn.sendRequest(Methods.editInline, {
      path: "a.txt",
      startLine: 1,
      endLine: 1,
      selected: "hello",
      before: "",
      after: "",
      instruction: "대문자로",
    });
    expect(result).toMatchObject({ replacement: "HELLO", model: "local-gemma" });
    expect(model.requests).toHaveLength(1);
    expect(JSON.stringify(model.requests[0]?.body)).toContain("대문자로");
    expect(JSON.stringify(model.requests[0]?.body["tools"] ?? null)).toBe("null");

    const refused = await errorOf(client.conn.sendRequest(Methods.editInline, { path: ".env", startLine: 1, endLine: 1, selected: "SECRET=1", before: "", after: "", instruction: "x" }));
    expect(refused.code).toBe(ErrorCodes.invalidParams);
    expect(model.requests).toHaveLength(1);

    const cp: { id: string; created: boolean } = await client.conn.sendRequest(Methods.checkpointCreate, { label: "인라인 편집 전(a.txt)" });
    expect(cp.id.length).toBeGreaterThan(6);
    const list: { checkpoints: Array<{ id: string; label: string }> } = await client.conn.sendRequest(Methods.checkpointList, {});
    expect(list.checkpoints.some((c) => c.id === cp.id && c.label === "인라인 편집 전(a.txt)")).toBe(true);
  }, 60000);

  it("신뢰하지 않은 폴더는 인라인 편집·체크포인트를 거부한다", async () => {
    model = await startFakeServer(say("x"));
    writeSettings(model.url);
    const client = connect();
    await initialize(client, { trusted: false });
    expect((await errorOf(client.conn.sendRequest(Methods.editInline, { path: "a.txt", startLine: 1, endLine: 1, selected: "hello", before: "", after: "", instruction: "x" }))).code).toBe(ErrorCodes.settings);
    expect((await errorOf(client.conn.sendRequest(Methods.checkpointCreate, { label: "x" }))).code).toBe(ErrorCodes.readOnly);
    expect(model.requests).toHaveLength(0);
  }, 30000);
});

describe.runIf(process.platform === "win32")("연결 확인·사용량(UI 설정 2단계)", () => {
  it("model/check 는 짧은 질문 하나로 답을 보고, 호출은 장부에 남아 usage/summary 에 보인다", async () => {
    model = await startFakeServer(say("ok"));
    writeSettings(model.url);
    const client = connect();
    await initialize(client);
    const check: { ok: boolean; model: string; reply?: string } = await client.conn.sendRequest(Methods.modelCheck, { id: "local-gemma" });
    expect(check).toMatchObject({ ok: true, model: "local-gemma", reply: "ok" });
    expect(model.requests).toHaveLength(1);
    const missing: { ok: boolean; error?: string } = await client.conn.sendRequest(Methods.modelCheck, { id: "없는-모델" });
    expect(missing.ok).toBe(false);
    expect(model.requests).toHaveLength(1);
    const usage: { month: string; all: { calls: number }; byModel: Record<string, { calls: number }> } = await client.conn.sendRequest(Methods.usageSummary, {});
    expect(usage.all.calls).toBe(1);
    expect(usage.byModel["local-gemma"]?.calls).toBe(1);
    const empty: { all: { calls: number } } = await client.conn.sendRequest(Methods.usageSummary, { month: "2001-01" });
    expect(empty.all.calls).toBe(0);
  }, 30000);
});

describe("규칙·연결 탭(UI 설정 3단계)", () => {
  it("project/status 는 AGENTS.md 계층과 크기, mcp/test 는 서버별 도구", async () => {
    model = await startFakeServer(say("x"));
    writeSettings(model.url);
    writeFileSync(path.join(project, "AGENTS.md"), "# 규칙\n- 한국어로\n");
    const client = connect();
    await initialize(client);
    const status: { agentsMd: { files: Array<{ file: string; exists: boolean; chars: number }>; fileLimit: number; totalLimit: number; total: number }; nexacro: { indexed: boolean } } =
      await client.conn.sendRequest(Methods.projectStatus, {});
    expect(status.agentsMd.files[0]).toMatchObject({ file: "AGENTS.md", exists: true });
    expect(status.agentsMd.total).toBe(status.agentsMd.files[0]?.chars);
    expect(status.agentsMd.fileLimit).toBeGreaterThan(0);
    expect(status.nexacro.indexed).toBe(false);
    const mcp: { servers: unknown[] } = await client.conn.sendRequest(Methods.mcpTest, {});
    expect(mcp.servers).toEqual([]);
    expect(model.requests).toHaveLength(0);
  }, 30000);
});
