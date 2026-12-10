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
  type ConfigSetParams,
  type CheckpointRestoreFileResult,
  type TaskDeleteResult,
} from "@codeagent/protocol";
import * as vscode from "vscode";
import type { CancellationToken } from "vscode-jsonrpc/node";
import type { CoreClient } from "./core/core-client.js";
import { ChatState } from "./model/chat-state.js";
import { effective, modeItems, modelItems, reasoningItems } from "./model/status-model.js";
import { pickContext, selectionChip, type ChipInput } from "./host/context.js";
import { isFromWebview, normalizeDisplay, type DisplayPrefs, type FromWebview, type ToWebview, type ToWebviewCommand } from "./model/messages.js";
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

const DISPLAY_KEY = "codeagent.display";

function budgetOf(budget: number | undefined): { contextBudget?: number } {
  return budget === undefined ? {} : { contextBudget: budget };
}

export class ChatView implements vscode.WebviewViewProvider, vscode.Disposable {
  static readonly viewId = "codeagent.chat";
  private view: vscode.WebviewView | undefined;
  private readonly folders = new Map<string, FolderView>();
  private selected: string | undefined;
  private timer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];
  approvalUi: ApprovalUi = {};
  /** 입력 툴바의 모드·모델·추론 강도 고르기(상태바가 맡는다 — 자동 모드 확인 창 포함) */
  selectionUi: { select(change: ConfigSetParams): Promise<void> } | undefined;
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
          this.warmUp();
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
        void this.loadStats(v);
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

  /**
   * 채팅 화면이 보이면 그 폴더의 코어를 미리 띄운다 — 모드·모델 고르기·컨텍스트 게이지가 첫 작업 전에도 보이게.
   * 꺼진 상태에서만(오류 뒤에는 다시 시도하지 않는다 — 다음 작업·명령이 다시 띄운다). 실패는 상태 줄(코어 오류)에 남는다
   */
  warmUp(): void {
    if (this.view?.visible !== true) return;
    const v = this.current();
    if (v === undefined || v.core !== "stopped") return;
    if (this.sessions.for(v.folder).current() !== undefined) return;
    this.ensureCore(v).catch((error: unknown) => this.log.warn(`코어 시작 실패: ${error instanceof Error ? error.message : String(error)}`));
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
    const chips = v.state.takeAttachments();
    v.state.begin(goal, chips.map((c) => c.label));
    try {
      const core = await this.ensureCore(v);
      const started = await core.startTask(chips.length === 0 ? { goal } : { goal, context: chips.map((c) => c.param) });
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
      void this.loadStats(v);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 작업 기록을 읽지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async onMessage(m: FromWebview): Promise<void> {
    const v = this.current();
    switch (m.type) {
      case "ready":
        this.post(true);
        this.warmUp();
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
        this.warmUp();
        return;
      case "showLog":
        this.log.show();
        return;
      case "openSettings":
        await vscode.commands.executeCommand("codeagent.openSettings");
        return;
      case "select":
        await this.selectionUi?.select({
          ...(m.mode === undefined ? {} : { mode: m.mode }),
          ...(m.model === undefined ? {} : { model: m.model }),
          ...(m.reasoning === undefined ? {} : { reasoning: m.reasoning }),
        });
        this.post(true);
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
      case "addContext":
        this.attach(v.folder, await pickContext(v.folder));
        await this.focusInput();
        return;
      case "closeHistory":
        v.state.closeHistory();
        return;
      case "removeContext":
        v.state.removeAttachment(m.id);
        return;
      case "restoreFile":
        await this.restoreFile(v, m.entry, m.checkpoint, m.path);
        return;
      case "deleteTask":
        await this.deleteTask(v, m.taskId);
        return;
    }
  }

  /** 다음 작업에 맥락을 붙인다(편집기·탐색기 메뉴, Ctrl+L, @) */
  attach(folder: vscode.WorkspaceFolder, chips: readonly ChipInput[]): void {
    const v = this.viewFor(folder);
    for (const chip of chips) v.state.addAttachment(chip);
    if (chips.length > 0) this.selected = folder.uri.toString();
  }

  /** 끝난 작업 요약에 파일별 더한·뺀 줄 수를 붙인다 */
  private async loadStats(v: FolderView): Promise<void> {
    const summary = v.state.lastSummary();
    if (summary?.startCheckpoint === undefined || summary.changedFiles.length === 0 || summary.fileStats !== undefined) return;
    try {
      const core = await this.ensureCore(v);
      const result = await core.checkpointDiff({ id: summary.startCheckpoint, stat: true, numstat: true });
      v.state.setFileStats(summary.id, result.files ?? []);
    } catch (error) {
      this.log.warn(`[${v.folder.name}] 파일별 줄 수를 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async restoreFile(v: FolderView, entryId: string, checkpoint: string, rel: string): Promise<void> {
    const ok = await vscode.window.showWarningMessage(
      `${rel} 만 작업 전으로 되돌릴까요?`,
      { modal: true, detail: "이 파일의 지금 내용은 사라집니다(되돌리기 전 상태는 새 체크포인트로 남습니다). 다른 파일은 그대로입니다." },
      "이 파일 되돌리기",
    );
    if (ok !== "이 파일 되돌리기") return;
    try {
      const core = await this.ensureCore(v);
      const result = await core.request<CheckpointRestoreFileResult>(Methods.checkpointRestoreFile, { id: checkpoint, path: rel });
      const what = { written: "작업 전 내용으로 되돌렸습니다", deleted: "작업 중 새로 만든 파일이라 지웠습니다", kept: "그때 있었는지 알 수 없어(고정 전 체크포인트) 그대로 두었습니다" }[result.action];
      v.state.markRestored(entryId, rel);
      void vscode.window.showInformationMessage(`CodeAgent: ${rel} — ${what} (되돌리기 전: ${result.safety.slice(0, 8)})`);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 되돌리지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async deleteTask(v: FolderView, taskId: string): Promise<void> {
    const goal = v.state.snapshot().history?.find((t) => t.taskId === taskId)?.goal ?? taskId;
    const ok = await vscode.window.showWarningMessage(
      "이 작업 기록을 지울까요?",
      { modal: true, detail: `${goal.split("\n")[0] ?? ""}\n\n작업 로그 파일을 지웁니다(되돌릴 수 없음). 체크포인트와 프로젝트 파일은 그대로입니다.` },
      "기록 지우기",
    );
    if (ok !== "기록 지우기") return;
    try {
      const core = await this.ensureCore(v);
      const result = await core.request<TaskDeleteResult>(Methods.taskDelete, { taskId });
      if (result.deleted) v.state.removeHistory(taskId);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 기록을 지우지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  // ── 웹뷰 ──────────────────────────────────────────────────────────────

  async reveal(): Promise<void> {
    if (this.view?.visible === true) return;
    await vscode.commands.executeCommand(`${ChatView.viewId}.focus`);
  }

  /** 채팅을 열고 입력 칸으로 간다(Ctrl+L) */
  async focusInput(withSelection = false): Promise<void> {
    if (withSelection) {
      const editor = vscode.window.activeTextEditor;
      const folder = editor === undefined ? undefined : vscode.workspace.getWorkspaceFolder(editor.document.uri);
      const chip = folder === undefined ? undefined : selectionChip(folder, editor);
      if (folder !== undefined && chip !== undefined) this.attach(folder, [chip]);
    }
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
      view.onDidChangeVisibility(() => {
        this.post(true);
        if (view.visible) this.warmUp();
      }),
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
      display: this.display,
      ...(v === undefined ? {} : { folder: v.folder.uri.toString() }),
      ...(v?.coreError === undefined ? {} : { coreError: v.coreError }),
      ...(v?.selection === undefined ? {} : { selection: v.selection }),
      ...(v?.settings === undefined
        ? {}
        : {
            picker: { modes: modeItems(v.settings, v.selection), models: modelItems(v.settings, v.selection), reasoning: reasoningItems(v.settings, v.selection) },
            ...budgetOf(effective(v.settings, v.selection).model?.contextBudget),
            ...(v.settings.policy === undefined ? {} : { policy: v.settings.policy }),
          }),
    };
    void this.view.webview.postMessage(message);
  }

  /** 화면 표시(UI 설정 3단계) — 확장의 globalState */
  get display(): DisplayPrefs {
    return normalizeDisplay(this.context.globalState.get(DISPLAY_KEY));
  }

  async setDisplay(prefs: DisplayPrefs): Promise<void> {
    await this.context.globalState.update(DISPLAY_KEY, normalizeDisplay(prefs));
    this.post(true);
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
