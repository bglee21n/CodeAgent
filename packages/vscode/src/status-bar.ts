/**
 * 상태바(3단계 계획 M21): 모드·모델·추론 강도·대기 순번. 누르면 빠른 선택 목록 → config/set.
 * 고른 값은 창(코어 세션) 동안만 유지하고 설정 파일을 고치지 않는다. 목록은 코어가 좁힌 범위만 보이고,
 * 코어가 config/set 에서 다시 확인한다(화면에서 막는 것만 믿지 않는다).
 */
import type { ConfigSetParams, Mode, ReasoningLevel } from "@codeagent/protocol";
import * as vscode from "vscode";
import type { ChatView, FolderView } from "./chat-view.js";
import { AUTO_MODE_CONFIRM, effective, modeItems, modelItems, reasoningItems, statusView, type PickItem } from "./model/status-model.js";

export const STATUS_COMMANDS = {
  mode: "codeagent.pickMode",
  model: "codeagent.pickModel",
  reasoning: "codeagent.pickReasoning",
  queue: "codeagent.queueStatus",
} as const;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class StatusBar implements vscode.Disposable {
  private readonly mode = vscode.window.createStatusBarItem("codeagent.mode", vscode.StatusBarAlignment.Left, 100);
  private readonly model = vscode.window.createStatusBarItem("codeagent.model", vscode.StatusBarAlignment.Left, 99);
  private readonly reasoning = vscode.window.createStatusBarItem("codeagent.reasoning", vscode.StatusBarAlignment.Left, 98);
  private readonly queue = vscode.window.createStatusBarItem("codeagent.queue", vscode.StatusBarAlignment.Left, 97);
  private readonly disposables: vscode.Disposable[] = [];
  /** 같은 모델의 게이트웨이 확인은 한 번만 */
  private readonly probing = new Set<string>();

  constructor(private readonly chat: ChatView) {
    this.mode.name = "CodeAgent 모드";
    this.model.name = "CodeAgent 모델";
    this.reasoning.name = "CodeAgent 추론 강도";
    this.queue.name = "CodeAgent 대기 순번";
    this.mode.command = STATUS_COMMANDS.mode;
    this.model.command = STATUS_COMMANDS.model;
    this.reasoning.command = STATUS_COMMANDS.reasoning;
    this.queue.command = STATUS_COMMANDS.queue;
    this.disposables.push(
      this.mode,
      this.model,
      this.reasoning,
      this.queue,
      chat.onDidChange(() => this.update()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.update()),
      vscode.commands.registerCommand(STATUS_COMMANDS.mode, () => this.pickMode()),
      vscode.commands.registerCommand(STATUS_COMMANDS.model, () => this.pickModel()),
      vscode.commands.registerCommand(STATUS_COMMANDS.reasoning, () => this.pickReasoning()),
      vscode.commands.registerCommand(STATUS_COMMANDS.queue, () => this.showQueue()),
    );
    this.update();
  }

  update(): void {
    const v = this.chat.current();
    if (v === undefined) {
      for (const item of [this.mode, this.model, this.reasoning, this.queue]) item.hide();
      return;
    }
    const snapshot = v.state.snapshot();
    const view = statusView({
      trusted: vscode.workspace.isTrusted,
      core: v.core,
      busy: snapshot.busy,
      ...(v.settings === undefined ? {} : { settings: v.settings }),
      ...(v.selection === undefined ? {} : { selection: v.selection }),
      ...(snapshot.queue === undefined ? {} : { queue: snapshot.queue }),
      ...(v.gateway === undefined ? {} : { gateway: v.gateway.kind }),
    });
    const show = (item: vscode.StatusBarItem, part: { text: string; tooltip: string } | undefined): void => {
      if (part === undefined) return item.hide();
      item.text = part.text;
      item.tooltip = part.tooltip;
      item.show();
    };
    show(this.mode, view.mode);
    show(this.model, view.model);
    show(this.reasoning, view.reasoning);
    show(this.queue, view.queue);
    this.queue.backgroundColor = view.queue?.warn === true ? new vscode.ThemeColor("statusBarItem.warningBackground") : undefined;
    this.probe(v);
  }

  /** 코어가 뜬 뒤 지금 모델이 게이트웨이인지 한 번 본다(로컬 Ollama 면 순번 항목을 숨긴다) */
  private probe(v: FolderView): void {
    if (v.core !== "ready" || v.settings === undefined) return;
    const model = effective(v.settings, v.selection).model?.id;
    if (model === undefined || v.gateway?.model === model) return;
    const key = `${v.folder.uri.toString()}\n${model}`;
    if (this.probing.has(key)) return;
    this.probing.add(key);
    const core = this.chat.sessionsFor(v.folder).current();
    if (core === undefined) return;
    core.queueStatus(model).then(
      (result) => {
        v.gateway = { model, kind: result.kind };
        this.update();
      },
      () => {
        v.gateway = { model, kind: "unreachable" };
        this.update();
      },
    );
  }

  private async target(): Promise<FolderView | undefined> {
    const v = this.chat.current();
    if (v === undefined) {
      void vscode.window.showInformationMessage("CodeAgent: 작업 폴더를 먼저 여세요.");
      return undefined;
    }
    try {
      await this.chat.ensureCore(v);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 코어를 시작하지 못했습니다 — ${message(error)}`);
      return undefined;
    }
    return v.settings === undefined ? undefined : v;
  }

  private async pick<T>(items: PickItem<T>[], title: string): Promise<T | undefined> {
    const chosen = await vscode.window.showQuickPick(
      items.map((i) => ({ ...i, label: `${i.picked ? "$(check) " : "      "}${i.label}` })),
      { title, placeHolder: "이 창에서만 유지됩니다(설정 파일은 바뀌지 않습니다 — 기본값은 설정 화면에서)" },
    );
    return chosen?.value;
  }

  private async send(v: FolderView, change: ConfigSetParams): Promise<void> {
    try {
      const core = await this.chat.ensureCore(v);
      const result = await core.configSet(change);
      this.chat.setSelection(v.folder, result.selection);
      if (change.model !== undefined) delete v.gateway;
      this.update();
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 바꾸지 못했습니다 — ${message(error)}`);
    }
  }

  /** 채팅 입력 툴바에서 고른 값(UI 2단계). 자동 모드는 상태바처럼 확인 창을 거친다 */
  async select(change: ConfigSetParams): Promise<void> {
    const v = await this.target();
    if (v?.settings === undefined) return;
    if (change.mode === "auto" && effective(v.settings, v.selection).mode !== "auto") {
      const ok = await vscode.window.showWarningMessage("자동 모드로 바꿀까요?", { modal: true, detail: AUTO_MODE_CONFIRM }, "자동 모드로");
      if (ok !== "자동 모드로") return;
    }
    await this.send(v, change);
  }

  async pickMode(): Promise<void> {
    const v = await this.target();
    if (v?.settings === undefined) return;
    if (!vscode.workspace.isTrusted) {
      void vscode.window.showInformationMessage("CodeAgent: 신뢰하지 않은 폴더라 읽기 전용입니다. 자동 모드를 고를 수 없습니다.");
    }
    const mode = await this.pick<Mode>(modeItems(v.settings, v.selection), "CodeAgent 모드");
    if (mode === undefined || mode === effective(v.settings, v.selection).mode) return;
    if (mode === "auto") {
      const ok = await vscode.window.showWarningMessage("자동 모드로 바꿀까요?", { modal: true, detail: AUTO_MODE_CONFIRM }, "자동 모드로");
      if (ok !== "자동 모드로") return;
    }
    await this.send(v, { mode });
  }

  async pickModel(): Promise<void> {
    const v = await this.target();
    if (v?.settings === undefined) return;
    const model = await this.pick<string>(modelItems(v.settings, v.selection), "CodeAgent 모델");
    if (model === undefined || model === effective(v.settings, v.selection).model?.id) return;
    await this.send(v, { model });
  }

  async pickReasoning(): Promise<void> {
    const v = await this.target();
    if (v?.settings === undefined) return;
    const items = reasoningItems(v.settings, v.selection);
    if (items.length === 0) {
      void vscode.window.showInformationMessage("CodeAgent: 이 모델의 프로필은 추론 강도를 고를 수 없습니다.");
      return;
    }
    const reasoning = await this.pick<ReasoningLevel>(items, "CodeAgent 추론 강도");
    if (reasoning === undefined || reasoning === effective(v.settings, v.selection).reasoning) return;
    await this.send(v, { reasoning });
  }

  /** 대기 현황을 한 번 조회한다(작업 중에는 model_queue 이벤트가 순번을 준다) */
  async showQueue(): Promise<void> {
    const v = await this.target();
    if (v?.settings === undefined) return;
    const model = effective(v.settings, v.selection).model?.id;
    try {
      const core = await this.chat.ensureCore(v);
      const result = await core.queueStatus(model);
      if (model !== undefined) v.gateway = { model, kind: result.kind };
      this.update();
      const text = result.lines.join("\n");
      if (result.kind === "gateway" || result.kind === "not_gateway") void vscode.window.showInformationMessage(`CodeAgent: ${text}`);
      else void vscode.window.showWarningMessage(`CodeAgent: ${text}`);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 대기 현황을 읽지 못했습니다 — ${message(error)}`);
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
