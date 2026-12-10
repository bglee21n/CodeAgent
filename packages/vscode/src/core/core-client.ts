/**
 * 코어 프로세스 하나(프로젝트 폴더 하나)와의 연결(3단계 계획 M18). VS Code API 를 쓰지 않는다 — 시험에서 그대로 돈다.
 * 코어는 VS Code 에 들어 있는 Node(Code.exe + ELECTRON_RUN_AS_NODE=1)로 띄운다(PRD 4장).
 */
import { spawn, type ChildProcess } from "node:child_process";
import {
  Methods,
  PROTOCOL_VERSION,
  type ApprovalRequestParams,
  type ApprovalResponse,
  type CheckpointDiffParams,
  type CheckpointDiffResult,
  type CheckpointListResult,
  type CheckpointRestoreResult,
  type ConfigChangedParams,
  type ConfigSetParams,
  type ConfigSetResult,
  type EditorConfirmOverwriteParams,
  type EditorConfirmOverwriteResult,
  type TaskModelPausedParams,
  type TaskModelPausedResult,
  type TaskExternalConsentParams,
  type TaskExternalConsentResult,
  type EditorLspDiagnosticsParams,
  type EditorLspDiagnosticsResult,
  type EditorLspLocationsResult,
  type EditorLspPositionParams,
  type EditorDirtyFilesParams,
  type EditorDirtyFilesResult,
  type InitializeResult,
  type QueueStatusResult,
  type SecretGetParams,
  type SecretGetResult,
  type TaskEventParams,
  type TaskFinishedParams,
  type TaskStartParams,
  type TaskStartResult,
} from "@codeagent/protocol";
import {
  createMessageConnection,
  StreamMessageReader,
  StreamMessageWriter,
  type CancellationToken,
  type MessageConnection,
} from "vscode-jsonrpc/node";

/** 코어 → 확장 요청에 답하는 쪽(화면) */
export interface CoreHost {
  approve(params: ApprovalRequestParams, token: CancellationToken): Promise<ApprovalResponse>;
  /** 있으면 initialize 의 capabilities.secrets = true */
  secrets?(params: SecretGetParams): Promise<SecretGetResult>;
  /** 있으면 capabilities.editor = true (M23) */
  dirtyFiles?(params: EditorDirtyFilesParams): Promise<EditorDirtyFilesResult>;
  confirmOverwrite?(params: EditorConfirmOverwriteParams, token: CancellationToken): Promise<EditorConfirmOverwriteResult>;
  /** 있으면 capabilities.modelPause = true (PRD 7.7): 모델 서버 장애로 멈춘 작업을 다시 시도할지 */
  modelPaused?(params: TaskModelPausedParams, token: CancellationToken): Promise<TaskModelPausedResult>;
  /** 있으면 capabilities.externalConsent = true (5단계 M32): 이 프로젝트에서 외부 공급자로 처음 보내도 되는지 */
  externalConsent?(params: TaskExternalConsentParams, token: CancellationToken): Promise<TaskExternalConsentResult>;
  /** 있으면 capabilities.lsp = true (4단계 M27) */
  lsp?: {
    diagnostics(params: EditorLspDiagnosticsParams, token: CancellationToken): Promise<EditorLspDiagnosticsResult>;
    definition(params: EditorLspPositionParams, token: CancellationToken): Promise<EditorLspLocationsResult>;
    references(params: EditorLspPositionParams, token: CancellationToken): Promise<EditorLspLocationsResult>;
  };
}

export interface CoreListeners {
  onTaskEvent?(params: TaskEventParams): void;
  onTaskFinished?(params: TaskFinishedParams): void;
  onConfigChanged?(params: ConfigChangedParams): void;
  /** 프로세스가 끝났다. expected: stop() 으로 끝냈는지 */
  onExit?(info: { code: number | null; signal: NodeJS.Signals | null; expected: boolean }): void;
  /** 코어 stderr 한 줄(로그 창용) */
  onLog?(line: string): void;
}

export interface CoreClientOptions {
  /** 코어 서버 번들(server.mjs) */
  serverPath: string;
  /** Node 실행 파일 — 확장에서는 process.execPath(Code.exe), 시험에서는 node */
  execPath: string;
  env: NodeJS.ProcessEnv;
  projectRoot: string;
  trusted: boolean;
  host: CoreHost;
  listeners?: CoreListeners;
  client?: { name: string; version: string };
}

/** 확장 호스트 환경에서 코어에 넘기지 않을 것: VS Code 내부 변수, Node 옵션 주입 */
const DROP = [/^VSCODE_/i, /^ELECTRON_/i, /^NODE_OPTIONS$/i, /^NODE_PATH$/i];

/** 코어 프로세스 환경변수. Code.exe 를 Node 로 돌리려면 ELECTRON_RUN_AS_NODE=1 */
export function coreEnv(base: NodeJS.ProcessEnv, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined && !DROP.some((re) => re.test(key))) env[key] = value;
  }
  return { ...env, ELECTRON_RUN_AS_NODE: "1", ...extra };
}

export class CoreClient {
  private child: ChildProcess | undefined;
  private conn: MessageConnection | undefined;
  private stopping = false;
  private initialized: InitializeResult | undefined;

  constructor(private readonly options: CoreClientOptions) {}

  get info(): InitializeResult | undefined {
    return this.initialized;
  }

  get running(): boolean {
    return this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** 프로세스를 띄우고 initialize 한다. 규약 버전이 다르거나 설정이 깨졌으면 오류(ResponseError) */
  async start(): Promise<InitializeResult> {
    if (this.child !== undefined) throw new Error("이미 시작했습니다");
    const o = this.options;
    const child = spawn(o.execPath, [o.serverPath], { stdio: ["pipe", "pipe", "pipe"], env: o.env, windowsHide: true });
    this.child = child;
    let stderr = "";
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
      const lines = stderr.split(/\r?\n/);
      stderr = lines.pop() ?? "";
      for (const line of lines) if (line !== "") o.listeners?.onLog?.(line);
    });
    const exited = new Promise<never>((_, reject) => {
      child.once("error", (error) => reject(new Error(`코어를 시작하지 못했습니다: ${error.message}`)));
      child.once("exit", (code, signal) => reject(new Error(`코어가 시작 중에 끝났습니다(종료 코드 ${String(code ?? signal)})`)));
    });
    exited.catch(() => undefined);
    child.once("exit", (code, signal) => {
      this.conn?.dispose();
      this.conn = undefined;
      o.listeners?.onExit?.({ code, signal, expected: this.stopping });
    });
    if (child.stdout === null || child.stdin === null) throw new Error("코어 표준 입출력을 열지 못했습니다");
    const conn = createMessageConnection(new StreamMessageReader(child.stdout), new StreamMessageWriter(child.stdin));
    this.conn = conn;
    conn.onRequest(Methods.approvalRequest, (p: ApprovalRequestParams, token) => o.host.approve(p, token));
    const secrets = o.host.secrets?.bind(o.host);
    if (secrets !== undefined) conn.onRequest(Methods.secretGet, (p: SecretGetParams) => secrets(p));
    const dirty = o.host.dirtyFiles?.bind(o.host);
    if (dirty !== undefined) conn.onRequest(Methods.editorDirtyFiles, (p: EditorDirtyFilesParams) => dirty(p));
    const confirm = o.host.confirmOverwrite?.bind(o.host);
    if (confirm !== undefined) conn.onRequest(Methods.editorConfirmOverwrite, (p: EditorConfirmOverwriteParams, token) => confirm(p, token));
    const paused = o.host.modelPaused?.bind(o.host);
    if (paused !== undefined) conn.onRequest(Methods.taskModelPaused, (p: TaskModelPausedParams, token) => paused(p, token));
    const consent = o.host.externalConsent?.bind(o.host);
    if (consent !== undefined) conn.onRequest(Methods.taskExternalConsent, (p: TaskExternalConsentParams, token) => consent(p, token));
    const lsp = o.host.lsp;
    if (lsp !== undefined) {
      conn.onRequest(Methods.editorLspDiagnostics, (p: EditorLspDiagnosticsParams, token) => lsp.diagnostics(p, token));
      conn.onRequest(Methods.editorLspDefinition, (p: EditorLspPositionParams, token) => lsp.definition(p, token));
      conn.onRequest(Methods.editorLspReferences, (p: EditorLspPositionParams, token) => lsp.references(p, token));
    }
    conn.onNotification(Methods.taskEvent, (p: TaskEventParams) => o.listeners?.onTaskEvent?.(p));
    conn.onNotification(Methods.taskFinished, (p: TaskFinishedParams) => o.listeners?.onTaskFinished?.(p));
    conn.onNotification(Methods.configChanged, (p: ConfigChangedParams) => o.listeners?.onConfigChanged?.(p));
    conn.listen();
    const init = conn.sendRequest<InitializeResult>(Methods.initialize, {
      protocolVersion: PROTOCOL_VERSION,
      projectRoot: o.projectRoot,
      trusted: o.trusted,
      capabilities: { secrets: secrets !== undefined, editor: dirty !== undefined, lsp: lsp !== undefined, modelPause: paused !== undefined, externalConsent: consent !== undefined },
      ...(o.client === undefined ? {} : { client: o.client }),
    });
    try {
      this.initialized = await Promise.race([init, exited]);
    } catch (error) {
      await this.stop();
      throw error;
    }
    return this.initialized;
  }

  private connection(): MessageConnection {
    if (this.conn === undefined) throw new Error("코어가 실행 중이 아닙니다");
    return this.conn;
  }

  startTask(params: TaskStartParams): Promise<TaskStartResult> {
    return this.connection().sendRequest(Methods.taskStart, params);
  }

  cancelTask(taskId: string): Promise<void> {
    return this.connection().sendNotification(Methods.taskCancel, { taskId });
  }

  configSet(params: ConfigSetParams): Promise<ConfigSetResult> {
    return this.connection().sendRequest(Methods.configSet, params);
  }

  queueStatus(model?: string): Promise<QueueStatusResult> {
    return this.connection().sendRequest(Methods.queueStatus, model === undefined ? {} : { model });
  }

  checkpointList(limit?: number): Promise<CheckpointListResult> {
    return this.connection().sendRequest(Methods.checkpointList, limit === undefined ? {} : { limit });
  }

  checkpointDiff(params: CheckpointDiffParams): Promise<CheckpointDiffResult> {
    return this.connection().sendRequest(Methods.checkpointDiff, params);
  }

  checkpointRestore(id: string): Promise<CheckpointRestoreResult> {
    return this.connection().sendRequest(Methods.checkpointRestore, { id });
  }

  /** 다른 요청(확장 → 코어) — 뒤 단계에서 더한 메시지 */
  request<R>(method: string, params: unknown, token?: CancellationToken): Promise<R> {
    return token === undefined ? this.connection().sendRequest<R>(method, params) : this.connection().sendRequest<R>(method, params, token);
  }

  /** shutdown 을 보내고 끝나기를 기다린다(응답이 없으면 프로세스를 끝낸다) */
  async stop(timeoutMs = 5000): Promise<void> {
    const child = this.child;
    if (child === undefined || !this.running) return;
    this.stopping = true;
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    try {
      await Promise.race([this.conn?.sendRequest(Methods.shutdown), new Promise((resolve) => setTimeout(resolve, timeoutMs))]);
    } catch {
      // 연결이 먼저 끊겼다
    }
    const killer = setTimeout(() => child.kill(), timeoutMs);
    await exited;
    clearTimeout(killer);
  }
}
