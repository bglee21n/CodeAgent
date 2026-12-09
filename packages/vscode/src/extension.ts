/**
 * CodeAgent VS Code 확장(3단계). 확장은 화면만 맡고, 에이전트는 폴더마다 띄우는 코어 프로세스가 한다(PRD 4장).
 * 이 패키지는 @codeagent/core 를 import 하지 않는다(ESLint 가 막는다) — 코어와는 @codeagent/protocol 메시지로만.
 */
import * as vscode from "vscode";
import { DiffApprovals } from "./approval-ui.js";
import { ChatView } from "./chat-view.js";
import { Sessions, pickFolder } from "./sessions.js";
import { StatusBar } from "./status-bar.js";
import { VirtualDocs } from "./virtual-docs.js";

/** 시험이 쓰는 확장 API(activate 의 반환값) */
export interface CodeAgentApi {
  sessions: Sessions;
  chat: ChatView;
  approvals: DiffApprovals;
  statusBar: StatusBar;
}

export function activate(context: vscode.ExtensionContext): CodeAgentApi {
  const log = vscode.window.createOutputChannel("CodeAgent", { log: true });
  const docs = new VirtualDocs();
  context.subscriptions.push(log, docs);

  // ChatView 와 Sessions 는 서로를 부른다 — 늦게 묶는다
  const ref: { chat?: ChatView } = {};
  const sessions = new Sessions({
    context,
    log,
    host: (folder) => ({
      approve: (params, token) => (ref.chat === undefined ? Promise.resolve({ approved: false }) : ref.chat.approve(folder, params, token)),
    }),
    listeners: (folder) => (ref.chat === undefined ? {} : ref.chat.listenersFor(folder)),
  });
  const chat = new ChatView(context, sessions, docs, log);
  ref.chat = chat;
  const approvals = new DiffApprovals(chat, docs);
  chat.approvalUi = approvals;
  context.subscriptions.push(approvals);
  const statusBar = new StatusBar(chat);
  context.subscriptions.push(statusBar);
  context.subscriptions.push(sessions, chat, vscode.window.registerWebviewViewProvider(ChatView.viewId, chat, { webviewOptions: { retainContextWhenHidden: false } }));
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      for (const folder of e.removed) void sessions.remove(folder);
    }),
  );

  const view = chat;
  context.subscriptions.push(
    vscode.commands.registerCommand("codeagent.openChat", () => view.reveal()),
    vscode.commands.registerCommand("codeagent.showLog", () => log.show()),
    vscode.commands.registerCommand("codeagent.cancelTask", () => view.cancel()),
    vscode.commands.registerCommand("codeagent.restartCore", async () => {
      const folder = await pickFolder();
      if (folder === undefined) return;
      try {
        const core = await sessions.for(folder).restart();
        void vscode.window.showInformationMessage(`CodeAgent: 코어 ${core.info?.coreVersion ?? ""} 를 다시 시작했습니다.`);
      } catch (error) {
        void vscode.window.showErrorMessage(`CodeAgent: 코어를 시작하지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
      }
    }),
  );

  return { sessions, chat: view, approvals, statusBar };
}

export function deactivate(): void {
  // Sessions 는 context.subscriptions 로 정리된다(코어에 shutdown)
}
