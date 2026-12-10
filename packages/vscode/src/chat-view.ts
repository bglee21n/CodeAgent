/**
 * 채팅 패널(3단계 계획 M19): 웹뷰 보기 하나, 폴더마다 화면 상태 하나. 작업 시작·중지·승인 카드·되돌리기·지난 작업.
 */
import { randomBytes } from "node:crypto";
import path from "node:path";
import {
  Methods,
  type ApprovalRequestParams,
  type ApprovalResponse,
  type ConfigChangedParams,
  type QueueStatusResult,
  type SessionSelection,
  type SettingsSummary,
  type TaskEventParams,
  type TaskFinishedParams,
  type TaskHistoryResult,
  type TaskLogResult,
  type RulesApplyResult,
} from "@codeagent/protocol";
import * as vscode from "vscode";
import type { CancellationToken } from "vscode-jsonrpc/node";
import type { CoreClient } from "./core/core-client.js";
import { ChatState } from "./model/chat-state.js";
import { isFromWebview, type FromWebview, type ToWebview, type ToWebviewCommand } from "./model/messages.js";
import type { Sessions } from "./sessions.js";
import { CHECKPOINT_SCHEME, type VirtualDocs } from "./virtual-docs.js";

interface PendingApproval {
  request: ApprovalRequestParams["request"];
  resolve: (answer: ApprovalResponse) => void;
}

export interface FolderView {
  folder: vscode.WorkspaceFolder;
  state: ChatState;
  core: ToWebview["core"];
  coreError?: string;
  selection?: SessionSelection;
  /** 코어가 보낸 유효 설정 요약(initialize·config/changed) — 상태바 목록(M21) */
  settings?: SettingsSummary;
  /** 마지막 queue/status 결과(주기 조회하지 않는다) */
  gateway?: { model: string; kind: QueueStatusResult["kind"] };
  pending: Map<string, PendingApproval>;
  finishedWaiters: Array<(p: TaskFinishedParams) => void>;
}

/** 승인 화면을 더하는 쪽(M20: diff 편집기) */
export interface ApprovalUi {
  /** 승인 요청이 들어왔다 — 파일 수정이면 diff 편집기를 연다 */
  opened?(folder: vscode.WorkspaceFolder, request: ApprovalRequestParams["request"]): void;
  /** 승인 요청이 끝났다(답했거나 거뒀다) — 연 편집기를 닫는다 */
  closed?(id: string, folder?: vscode.WorkspaceFolder): void;
  /** 승인 전 확인(destructive 등급은 확인 창). false 면 답하지 않는다 */
  confirmApprove?(folder: vscode.WorkspaceFolder, id: string): Promise<boolean>;
  /** 카드의 "diff 편집기로 보기" */
  show?(folder: vscode.WorkspaceFolder, request: ApprovalRequestParams["request"]): void;
  /** 명령 승인 카드에 붙일 저장하지 않은 파일 수(M23) */
  dirtyCount?(folder: vscode.WorkspaceFolder): number;
}

export class ChatView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "codeagent.chat";
  private view: vscode.WebviewView | undefined;
  private readonly folders = new Map<string, FolderView>();
  private selected: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  approvalUi: ApprovalUi = {};
  private readonly changeListeners: Array<() => void> = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly sessions: Sessions,
    private readonly docs: VirtualDocs,
    private readonly log: vscode.LogOutputChannel,
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(() => this.post()),
      vscode.window.onDidChangeActiveTextEditor((editor) => {
        // 진행 중 작업이 없으면 활성 편집기의 폴더를 따라간다
        const owner = editor === undefined ? undefined : vscode.workspace.getWorkspaceFolder(editor.document.uri);
        if (owner !== undefined && this.current()?.state.isBusy !== true && owner.uri.toString() !== this.selected) {
          this.selected = owner.uri.toString();
          this.post();
        }
      }),
    );
  }

  // ── 폴더별 상태 ───────────────────────────────────────────────────────

  viewFor(folder: vscode.WorkspaceFolder): FolderView {
    const key = folder.uri.toString();
    let v = this.folders.get(key);
    if (v === undefined) {
      const state = new ChatState();
      v = { folder, state, core: "stopped", pending: new Map(), finishedWaiters: [] };
      state.onChange(() => this.post());
      this.folders.set(key, v);
    }
    return v;
  }

  /** 화면 상태가 바뀌었다(상태바가 듣는다) */
  onDidChange(listener: () => void): vscode.Disposable {
    this.changeListeners.push(listener);
    return new vscode.Disposable(() => {
      const i = this.changeListeners.indexOf(listener);
      if (i >= 0) this.changeListeners.splice(i, 1);
    });
  }

  /** 지금 보이는 폴더(진행 중 작업이 없으면 활성 편집기의 폴더) */
  current(): FolderView | undefined {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) return undefined;
    const key = this.selected ?? vscode.window.activeTextEditor?.document.uri.toString();
    const folder =
      folders.find((f) => f.uri.toString() === this.selected) ??
      (key === undefined ? undefined : vscode.workspace.getWorkspaceFolder(vscode.Uri.parse(key))) ??
      folders[0];
    return folder === undefined ? undefined : this.viewFor(folder);
  }

  /** 코어 이벤트(Sessions 의 listeners) */
  listenersFor(folder: vscode.WorkspaceFolder): {
    onTaskEvent: (p: TaskEventParams) => void;
    onTaskFinished: (p: TaskFinishedParams) => void;
    onConfigChanged: (p: ConfigChangedParams) => void;
    onExit: (info: { expected: boolean }) => void;
  } {
    return {
      onTaskEvent: (p) => {
        const v = this.viewFor(folder);
        if (p.taskId === v.state.currentTask) v.state.apply(p.event);
      },
      onTaskFinished: (p) => {
        const v = this.viewFor(folder);
        v.state.finish(p);
        this.dropPending(v);
        for (const w of v.finishedWaiters.splice(0)) w(p);
      },
      onConfigChanged: (p) => {
        const v = this.viewFor(folder);
        v.selection = p.selection;
        v.settings = p.settings;
        this.post();
      },
      onExit: (info) => {
        const v = this.viewFor(folder);
        v.core = info.expected ? "stopped" : "error";
        if (!info.expected) v.coreError = "코어가 비정상 종료했습니다";
        // 코어가 없으니 대기 중 승인은 답할 곳이 없다(코어 쪽은 연결 끊김으로 거절 처리 — M17)
        this.dropPending(v, "withdrawn");
        this.post();
      },
    };
  }

  /** 대기 중 승인을 모두 끝낸다(작업 종료·코어 종료). 열린 diff 편집기도 닫는다 */
  private dropPending(v: FolderView, state?: "withdrawn"): void {
    for (const [id, pending] of v.pending) {
      if (state !== undefined) v.state.resolveApproval(id, state);
      pending.resolve({ approved: false });
      this.approvalUi.closed?.(id, v.folder);
    }
    v.pending.clear();
  }

  /** 코어의 approval/request — 채팅에 승인 카드를 붙이고 답을 기다린다 */
  approve(folder: vscode.WorkspaceFolder, params: ApprovalRequestParams, token: CancellationToken): Promise<ApprovalResponse> {
    const v = this.viewFor(folder);
    const request = params.request;
    const exec = request.grade !== "read" && request.grade !== "write";
    v.state.addApproval(request, exec ? this.approvalUi.dirtyCount?.(folder) : undefined);
    this.selected = folder.uri.toString();
    void this.reveal();
    return new Promise<ApprovalResponse>((resolve) => {
      v.pending.set(request.id, { request, resolve });
      this.approvalUi.opened?.(folder, request);
      token.onCancellationRequested(() => {
        // 정책이 바뀌어(자동 모드 등) 코어가 묻기를 거뒀다
        if (!v.pending.has(request.id)) return;
        v.pending.delete(request.id);
        v.state.resolveApproval(request.id, "withdrawn");
        this.approvalUi.closed?.(request.id, folder);
        resolve({ approved: false });
      });
    });
  }

  /** 승인 카드·diff 편집기 단추·명령에서 */
  answer(id: string, answer: ApprovalResponse, folderKey?: string): boolean {
    const views = folderKey === undefined ? [...this.folders.values()] : [this.folders.get(folderKey)].filter((v) => v !== undefined);
    for (const v of views) {
      const pending = v.pending.get(id);
      if (pending === undefined) continue;
      v.pending.delete(id);
      v.state.resolveApproval(id, answer.approved ? "approved" : "rejected", answer.feedback);
      this.approvalUi.closed?.(id, v.folder);
      pending.resolve(answer);
      return true;
    }
    return false;
  }

  /** 대기 중 승인. 폴더마다 승인 번호가 따로 매겨지므로 보이는 폴더를 먼저 본다 */
  pendingRequest(id: string): { folder: vscode.WorkspaceFolder; request: ApprovalRequestParams["request"] } | undefined {
    const shown = this.current();
    const mine = shown?.pending.get(id);
    if (shown !== undefined && mine !== undefined) return { folder: shown.folder, request: mine.request };
    for (const v of this.folders.values()) {
      const p = v.pending.get(id);
      if (p !== undefined) return { folder: v.folder, request: p.request };
    }
    return undefined;
  }

  // ── 작업 ──────────────────────────────────────────────────────────────

  async ensureCore(v: FolderView): Promise<CoreClient> {
    const sup = this.sessions.for(v.folder);
    if (sup.current() === undefined) {
      v.core = "starting";
      this.post();
    }
    try {
      const core = await sup.get();
      v.core = "ready";
      delete v.coreError;
      if (v.selection === undefined && core.info !== undefined) v.selection = core.info.selection;
      if (v.settings === undefined && core.info !== undefined) v.settings = core.info.settings;
      this.post();
      return core;
    } catch (error) {
      v.core = "error";
      v.coreError = error instanceof Error ? error.message : String(error);
      this.post();
      throw error;
    }
  }

  /** 작업 시작. 시작하면 taskId, 못 하면 undefined(화면에 이유를 남긴다) */
  async startTask(goal: string, folder?: vscode.WorkspaceFolder): Promise<string | undefined> {
    const v = folder === undefined ? this.current() : this.viewFor(folder);
    if (v === undefined || v.state.isBusy) return undefined;
    v.state.begin(goal);
    try {
      const core = await this.ensureCore(v);
      const started = await core.startTask({ goal });
      this.sessions.for(v.folder).markTask(started.taskId);
      v.state.started(started.taskId);
      return started.taskId;
    } catch (error) {
      v.state.failedToStart(`작업을 시작하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  /** 코어를 다시 띄웠다(신뢰 부여 등) — 설정 요약·선택을 새 세션 값으로 */
  coreRestarted(folder: vscode.WorkspaceFolder, core: CoreClient): void {
    const v = this.viewFor(folder);
    v.core = "ready";
    delete v.coreError;
    delete v.gateway;
    if (core.info !== undefined) {
      v.settings = core.info.settings;
      v.selection = core.info.selection;
    }
    this.post();
  }

  /** 폴더의 코어 감독자(상태바가 쓴다) */
  sessionsFor(folder: vscode.WorkspaceFolder): ReturnType<Sessions["for"]> {
    return this.sessions.for(folder);
  }

  /** 시험용: 작업이 끝나기를 기다린다 */
  waitFinished(folder: vscode.WorkspaceFolder): Promise<TaskFinishedParams> {
    return new Promise((resolve) => this.viewFor(folder).finishedWaiters.push(resolve));
  }

  async cancel(folder?: vscode.WorkspaceFolder): Promise<void> {
    const v = folder === undefined ? this.current() : this.viewFor(folder);
    const taskId = v?.state.currentTask;
    if (v === undefined || taskId === undefined || !v.state.isBusy) return;
    await this.sessions.for(v.folder).current()?.cancelTask(taskId);
  }

  private async openDiff(v: FolderView, rel: string, checkpoint: string): Promise<void> {
    try {
      const core = await this.ensureCore(v);
      const before = await core.request<{ exists: boolean; binary: boolean; text: string }>(Methods.checkpointFile, { id: checkpoint, path: rel });
      if (before.binary) {
        void vscode.window.showInformationMessage(`CodeAgent: 이진 파일이라 비교할 수 없습니다 — ${rel}`);
        return;
      }
      const left = this.docs.put(CHECKPOINT_SCHEME, checkpoint.slice(0, 12), rel, before.exists ? before.text : "");
      const right = vscode.Uri.file(path.join(v.folder.uri.fsPath, ...rel.split("/")));
      await vscode.commands.executeCommand("vscode.diff", left, right, `${path.basename(rel)} (작업 전 ↔ 지금)`);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 비교하지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async restore(v: FolderView, checkpoint: string): Promise<void> {
    try {
      const core = await this.ensureCore(v);
      const stat = await core.checkpointDiff({ id: checkpoint, stat: true });
      if (stat.diff.trim() === "") {
        void vscode.window.showInformationMessage("CodeAgent: 지금 상태와 같습니다. 되돌릴 것이 없습니다.");
        return;
      }
      const ok = await vscode.window.showWarningMessage(
        "작업 전 상태로 되돌릴까요?",
        { modal: true, detail: `체크포인트 뒤에 바뀐 파일(되돌리면 이 변경이 사라집니다):\n${stat.diff.trim()}\n\n되돌리기 전 상태는 새 체크포인트로 남습니다.` },
        "되돌리기",
      );
      if (ok !== "되돌리기") return;
      const result = await core.checkpointRestore(checkpoint);
      void vscode.window.showInformationMessage(`CodeAgent: 되돌렸습니다 — 다시 쓴 파일 ${result.written}개, 지운 파일 ${result.deleted.length}개 (되돌리기 전: ${result.safety.slice(0, 8)})`);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 되돌리지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** 규칙 후보 반영(M30): 코어가 diff 승인(approval/request)을 거쳐 쓴다 */
  private async ruleApply(v: FolderView, entryId: string, candidateId: string, toRoot: boolean): Promise<void> {
    const entry = v.state.rules(entryId);
    if (entry === undefined) return;
    if (v.state.isBusy) {
      void vscode.window.showInformationMessage("CodeAgent: 작업이 끝난 뒤 반영할 수 있습니다.");
      return;
    }
    v.state.setRule(entryId, candidateId, "working");
    try {
      const core = await this.ensureCore(v);
      const result = await core.request<RulesApplyResult>(Methods.rulesApply, { taskId: entry.taskId, candidateId, ...(toRoot ? { toRoot: true } : {}) });
      v.state.setRule(entryId, candidateId, result.status, result.status === "applied" ? result.file : result.message, result.status === "applied" ? result.checkpoint : undefined);
    } catch (error) {
      v.state.setRule(entryId, candidateId, "failed", error instanceof Error ? error.message : String(error));
    }
  }

  private async ruleDismiss(v: FolderView, entryId: string, candidateId: string): Promise<void> {
    const entry = v.state.rules(entryId);
    if (entry === undefined) return;
    try {
      const core = await this.ensureCore(v);
      await core.request(Methods.rulesDismiss, { taskId: entry.taskId, candidateId });
    } catch {
      // 코어가 이미 잊은 후보(다시 시작 등)여도 화면에서는 버린다
    }
    v.state.setRule(entryId, candidateId, "dismissed");
  }

  private async history(v: FolderView): Promise<void> {
    try {
      const core = await this.ensureCore(v);
      const result = await core.request<TaskHistoryResult>(Methods.taskHistory, { limit: 30 });
      v.state.setHistory(result.tasks);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 지난 작업을 읽지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async openTask(v: FolderView, taskId: string): Promise<void> {
    try {
      const core = await this.ensureCore(v);
      const goal = v.state.snapshot().history?.find((t) => t.taskId === taskId)?.goal ?? taskId;
      const result = await core.request<TaskLogResult>(Methods.taskLog, { taskId });
      v.state.showPast(taskId, goal, result.events);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 작업 기록을 읽지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async onMessage(m: FromWebview): Promise<void> {
    const v = this.current();
    switch (m.type) {
      case "ready":
        this.post(true);
        return;
      case "start":
        await this.startTask(m.goal);
        return;
      case "cancel":
        await this.cancel();
        return;
      case "approve": {
        const p = this.pendingRequest(m.id);
        if (p === undefined) return;
        const key = p.folder.uri.toString();
        if (this.approvalUi.confirmApprove !== undefined && !(await this.approvalUi.confirmApprove(p.folder, m.id))) return;
        this.answer(m.id, { approved: true }, key);
        return;
      }
      case "reject": {
        const p = this.pendingRequest(m.id);
        if (p === undefined) return;
        this.answer(m.id, m.feedback.trim() === "" ? { approved: false } : { approved: false, feedback: m.feedback.trim() }, p.folder.uri.toString());
        return;
      }
      case "openApproval": {
        const p = this.pendingRequest(m.id);
        if (p !== undefined) this.approvalUi.show?.(p.folder, p.request);
        return;
      }
      case "selectFolder":
        this.selected = m.key;
        this.post();
        return;
      case "showLog":
        this.log.show();
        return;
      case "copy":
        await vscode.env.clipboard.writeText(m.text);
        void vscode.window.setStatusBarMessage("CodeAgent: 코드를 복사했습니다", 2000);
        return;
      default:
        break;
    }
    if (v === undefined) return;
    switch (m.type) {
      case "openDiff":
        await this.openDiff(v, m.path, m.checkpoint);
        return;
      case "restore":
        await this.restore(v, m.checkpoint);
        return;
      case "history":
        await this.history(v);
        return;
      case "openTask":
        await this.openTask(v, m.taskId);
        return;
      case "clear":
        v.state.clear();
        return;
      case "ruleApply":
        await this.ruleApply(v, m.entry, m.candidate, m.toRoot === true);
        return;
      case "ruleDismiss":
        await this.ruleDismiss(v, m.entry, m.candidate);
        return;
    }
  }

  // ── 웹뷰 ──────────────────────────────────────────────────────────────

  async reveal(): Promise<void> {
    if (this.view?.visible === true) return;
    await vscode.commands.executeCommand(`${ChatView.viewId}.focus`);
  }

  /** 채팅을 열고 입력 칸으로 간다(Ctrl+L) */
  async focusInput(): Promise<void> {
    await vscode.commands.executeCommand(`${ChatView.viewId}.focus`);
    const command: ToWebviewCommand = { type: "focusInput" };
    void this.view?.webview.postMessage(command);
  }

  /** 뷰 제목 줄: 새 대화(지난 작업 보기를 닫고 화면을 비운다) */
  newChat(): void {
    const v = this.current();
    if (v === undefined || v.state.isBusy) {
      if (v?.state.isBusy === true) void vscode.window.showInformationMessage("CodeAgent: 진행 중인 작업이 끝난 뒤 새 대화를 열 수 있습니다.");
      return;
    }
    v.state.clear();
  }

  /** 뷰 제목 줄: 지난 작업 */
  async showHistory(): Promise<void> {
    const v = this.current();
    if (v === undefined) return;
    await this.reveal();
    await this.history(v);
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
    const scripts = vscode.Uri.joinPath(this.context.extensionUri, "out", "webview");
    view.webview.options = { enableScripts: true, localResourceRoots: [media, scripts] };
    const nonce = randomBytes(16).toString("base64");
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, "chat.css"));
    const js = view.webview.asWebviewUri(vscode.Uri.joinPath(scripts, "chat.js"));
    const csp = `default-src 'none'; style-src ${view.webview.cspSource}; script-src 'nonce-${nonce}'; img-src ${view.webview.cspSource} data:;`;
    view.webview.html = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><link rel="stylesheet" href="${css.toString()}"></head>
<body><div id="app"></div><script nonce="${nonce}" src="${js.toString()}"></script></body></html>`;
    this.disposables.push(
      view.webview.onDidReceiveMessage((m: unknown) => {
        if (isFromWebview(m)) void this.onMessage(m);
      }),
      view.onDidChangeVisibility(() => this.post(true)),
    );
    view.onDidDispose(() => (this.view = undefined));
  }

  /** 화면 상태를 보낸다. 모델 출력 조각이 잦으므로 50ms 로 모은다 */
  post(now = false): void {
    for (const l of this.changeListeners) l();
    if (this.view === undefined) return;
    if (!now) {
      this.timer ??= setTimeout(() => {
        this.timer = undefined;
        this.post(true);
      }, 50);
      return;
    }
    const v = this.current();
    const message: ToWebview = {
      type: "state",
      folders: (vscode.workspace.workspaceFolders ?? []).map((f) => ({ key: f.uri.toString(), name: f.name })),
      trusted: vscode.workspace.isTrusted,
      core: v?.core ?? "stopped",
      chat: v?.state.snapshot() ?? { busy: false, entries: [] },
      ...(v === undefined ? {} : { folder: v.folder.uri.toString() }),
      ...(v?.coreError === undefined ? {} : { coreError: v.coreError }),
      ...(v?.selection === undefined ? {} : { selection: v.selection }),
    };
    void this.view.webview.postMessage(message);
  }

  /** 상태바(M21)가 쓰는 선택 갱신 */
  setSelection(folder: vscode.WorkspaceFolder, selection: SessionSelection): void {
    this.viewFor(folder).selection = selection;
    this.post();
  }

  dispose(): void {
    if (this.timer !== undefined) clearTimeout(this.timer);
    for (const d of this.disposables) d.dispose();
  }
}
