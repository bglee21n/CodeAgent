/**
 * CodeAgent VS Code 확장(3단계). 확장은 화면만 맡고, 에이전트는 폴더마다 띄우는 코어 프로세스가 한다(PRD 4장).
 * 이 패키지는 @codeagent/core 를 import 하지 않는다(ESLint 가 막는다) — 코어와는 @codeagent/protocol 메시지로만.
 */
import * as vscode from "vscode";
import { suggestAgentsMd, type Ask, type SuggestResult } from "./agents-md-suggest.js";
import { DiffApprovals } from "./approval-ui.js";
import { confirmOverwrite, dirtyFiles } from "./host/editor.js";
import { lspDefinition, lspDiagnostics, lspReferences } from "./host/lsp.js";
import { addModel, removeModel, setPlanModel } from "./host/models.js";
import { Secrets } from "./host/secrets.js";
import { Methods, type ConfigModelListResult } from "@codeagent/protocol";
import { SettingsPanel } from "./settings/panel.js";
import { ChatView } from "./chat-view.js";
import { fileChip } from "./host/context.js";
import { InlineEdit } from "./inline-edit.js";
import { Sessions, pickFolder } from "./sessions.js";
import { StatusBar } from "./status-bar.js";
import { VirtualDocs } from "./virtual-docs.js";

/** 시험이 쓰는 확장 API(activate 의 반환값) */
export interface CodeAgentApi {
  sessions: Sessions;
  chat: ChatView;
  approvals: DiffApprovals;
  statusBar: StatusBar;
  secrets: Secrets;
  settings: SettingsPanel;
  inline: InlineEdit;
  /** AGENTS.md 초안 권하기(시험은 ask 를 바꿔 부른다) */
  suggestAgentsMd: (folder: vscode.WorkspaceFolder, ask?: Ask) => Promise<SuggestResult>;
}

export function activate(context: vscode.ExtensionContext): CodeAgentApi {
  const log = vscode.window.createOutputChannel("CodeAgent", { log: true });
  const docs = new VirtualDocs();
  const secrets = new Secrets(context.secrets, log);
  context.subscriptions.push(log, docs);

  // ChatView 와 Sessions 는 서로를 부른다 — 늦게 묶는다
  const ref: { chat?: ChatView } = {};
  const sessions: Sessions = new Sessions({
    context,
    log,
    host: (folder) => ({
      approve: (params, token) => (ref.chat === undefined ? Promise.resolve({ approved: false }) : ref.chat.approve(folder, params, token)),
      // 비밀값은 SecretStorage 에서만(코어는 메모리에만 둔다)
      secrets: (params) => secrets.get(params, () => sessions.existing(folder)?.current()),
      // 사용자 동시 편집(M23): 저장하지 않은 편집기 변경이 있는 파일은 보류하고 묻는다
      dirtyFiles: (params) => dirtyFiles(folder, params),
      confirmOverwrite: (params, token) => confirmOverwrite(folder, params, token),
      // 모델 서버 장애(PRD 7.7): 작업은 멈춘 채 답을 기다린다 — 다시 시도하거나 중지한다
      modelPaused: (params, token) => askModelPaused(folder, params, token),
      externalConsent: (params, token) => askExternalConsent(folder, params, token),
      // 편집기 언어 기능(M27): 진단·정의·참조
      lsp: {
        diagnostics: (params, token) => lspDiagnostics(folder, params, token),
        definition: (params, token) => lspDefinition(folder, params, token),
        references: (params, token) => lspReferences(folder, params, token),
      },
    }),
    listeners: (folder) => (ref.chat === undefined ? {} : ref.chat.listenersFor(folder)),
  });
  const chat = new ChatView(context, sessions, docs, log);
  ref.chat = chat;
  const approvals = new DiffApprovals(chat, docs);
  chat.approvalUi = approvals;
  context.subscriptions.push(approvals);
  const statusBar = new StatusBar(chat);
  chat.selectionUi = statusBar;
  const settings = new SettingsPanel(context, chat, secrets);
  context.subscriptions.push(statusBar, settings);

  // AGENTS.md 가 없는 폴더를 처음 열면 초안 만들기를 한 번 권한다(PRD 3장 2번)
  const suggest = (folder: vscode.WorkspaceFolder, ask?: Ask): Promise<SuggestResult> =>
    suggestAgentsMd(context, folder, () => settings.initAgentsMd(chat.viewFor(folder)), ask).catch((error: unknown) => {
      log.warn(`[${folder.name}] AGENTS.md 권유 실패: ${error instanceof Error ? error.message : String(error)}`);
      return "skipped" as const;
    });
  const suggestAll = (folders: readonly vscode.WorkspaceFolder[]): void => {
    if (context.extensionMode === vscode.ExtensionMode.Test) return; // 시험은 api.suggestAgentsMd 로 직접 부른다
    for (const folder of folders) void suggest(folder);
  };
  suggestAll(vscode.workspace.workspaceFolders ?? []);

  // Workspace Trust 가 신뢰의 유일한 출처다. 신뢰를 주면 코어 세션을 다시 연다(진행 중 작업은 끝난 뒤)
  context.subscriptions.push(
    vscode.workspace.onDidGrantWorkspaceTrust(async () => {
      suggestAll(vscode.workspace.workspaceFolders ?? []);
      for (const folder of vscode.workspace.workspaceFolders ?? []) {
        const sup = sessions.existing(folder);
        if (sup?.current() === undefined) continue;
        const reopen = async (): Promise<void> => {
          try {
            chat.coreRestarted(folder, await sup.restart(true));
            log.info(`[${folder.name}] 신뢰를 받아 코어 세션을 다시 열었습니다`);
          } catch (error) {
            log.error(`[${folder.name}] 코어를 다시 열지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
          }
        };
        if (chat.viewFor(folder).state.isBusy) {
          void vscode.window.showInformationMessage(`CodeAgent: ${folder.name} 의 작업이 끝나면 신뢰한 폴더로 다시 엽니다.`);
          void chat.waitFinished(folder).then(reopen);
        } else {
          await reopen();
        }
      }
    }),
  );
  context.subscriptions.push(sessions, chat, vscode.window.registerWebviewViewProvider(ChatView.viewId, chat, { webviewOptions: { retainContextWhenHidden: false } }));
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      for (const folder of e.removed) void sessions.remove(folder);
      suggestAll(e.added);
    }),
  );

  const view = chat;
  // 인라인 편집(UI 채팅 3단계, Ctrl+I)
  const inline = new InlineEdit({
    core: (folder) => chat.ensureCore(chat.viewFor(folder)),
    busy: (folder) => chat.viewFor(folder).state.isBusy,
    trusted: () => vscode.workspace.isTrusted,
    log: (line) => log.info(line),
  });
  context.subscriptions.push(
    inline,
    vscode.commands.registerCommand("codeagent.inlineEdit", (instruction?: unknown) => inline.start(typeof instruction === "string" ? instruction : undefined)),
    vscode.commands.registerCommand("codeagent.inlineAccept", (id?: number) => inline.resolve(true, typeof id === "number" ? id : undefined)),
    vscode.commands.registerCommand("codeagent.inlineReject", (id?: number) => inline.resolve(false, typeof id === "number" ? id : undefined)),
  );
  context.subscriptions.push(
    vscode.commands.registerCommand("codeagent.openChat", () => view.reveal()),
    vscode.commands.registerCommand("codeagent.showLog", () => log.show()),
    vscode.commands.registerCommand("codeagent.focusChat", () => view.focusInput(true)),
    // 편집기 우클릭: 선택 영역을 다음 작업의 맥락으로(UI 2단계)
    vscode.commands.registerCommand("codeagent.addSelection", () => view.focusInput(true)),
    // 탐색기 우클릭: 파일(여러 개 가능)을 맥락으로
    vscode.commands.registerCommand("codeagent.addFileContext", async (uri?: vscode.Uri, uris?: vscode.Uri[]) => {
      const targets = uris !== undefined && uris.length > 0 ? uris : uri === undefined ? [] : [uri];
      for (const target of targets) {
        const folder = vscode.workspace.getWorkspaceFolder(target);
        const chip = folder === undefined ? undefined : fileChip(folder, target);
        if (folder !== undefined && chip !== undefined) view.attach(folder, [chip]);
      }
      await view.focusInput();
    }),
    vscode.commands.registerCommand("codeagent.newChat", () => view.newChat()),
    vscode.commands.registerCommand("codeagent.showHistory", () => view.showHistory()),
    vscode.commands.registerCommand("codeagent.openSettings", () => settings.open()),
    vscode.commands.registerCommand("codeagent.initAgentsMd", () => settings.initAgentsMd()),
    vscode.commands.registerCommand("codeagent.login", async (modelId?: string) => {
      const v = chat.current();
      if (v === undefined) return;
      let core;
      try {
        core = await chat.ensureCore(v);
      } catch (error) {
        void vscode.window.showErrorMessage(`CodeAgent: 코어를 시작하지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      // 허용 정책으로 걸러지기 전 목록 — 외부 모델도 허용 전에 키를 넣을 수 있다(M34)
      let registered: ConfigModelListResult["models"];
      try {
        registered = (await core.request<ConfigModelListResult>(Methods.configModelList, {})).models;
      } catch {
        registered = v.settings?.models.map((m) => ({ ...m, baseUrl: "", api: "openai" })) ?? [];
      }
      const models = registered.filter((m): m is typeof m & { secret: string } => m.secret !== undefined);
      if (models.length === 0) {
        void vscode.window.showInformationMessage("CodeAgent: 토큰이 필요한 모델이 설정에 없습니다(모델 연결의 secret 이름).");
        return;
      }
      const model =
        models.find((m) => m.id === modelId) ??
        (models.length === 1
          ? models[0]
          : (await vscode.window.showQuickPick(
              models.map((m) => ({ label: m.label ?? m.id, description: `토큰 이름 ${m.secret}`, model: m })),
              { title: "게이트웨이 로그인 — 모델" },
            ))?.model);
      if (model === undefined) return;
      await secrets.login(core, { id: model.id, secret: model.secret, external: model.external, ...(model.label === undefined ? {} : { label: model.label }) });
    }),
    vscode.commands.registerCommand("codeagent.addModel", async () => {
      const v = chat.current();
      if (v === undefined) return undefined;
      try {
        return await addModel(await chat.ensureCore(v), secrets);
      } catch (error) {
        void vscode.window.showErrorMessage(`CodeAgent: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    }),
    vscode.commands.registerCommand("codeagent.setPlanModel", async () => {
      const v = chat.current();
      if (v === undefined) return undefined;
      try {
        return await setPlanModel(await chat.ensureCore(v));
      } catch (error) {
        void vscode.window.showErrorMessage(`CodeAgent: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    }),
    vscode.commands.registerCommand("codeagent.removeModel", async () => {
      const v = chat.current();
      if (v === undefined) return undefined;
      try {
        return await removeModel(await chat.ensureCore(v), secrets);
      } catch (error) {
        void vscode.window.showErrorMessage(`CodeAgent: ${error instanceof Error ? error.message : String(error)}`);
        return undefined;
      }
    }),
    vscode.commands.registerCommand("codeagent.logout", async () => {
      const names = [...new Set((chat.current()?.settings?.models ?? []).flatMap((m) => (m.secret === undefined ? [] : [m.secret])))];
      const name = names.length === 1 ? names[0] : await vscode.window.showQuickPick(names, { title: "로그아웃할 토큰" });
      if (name === undefined) return;
      await secrets.remove(name);
      void vscode.window.showInformationMessage(`CodeAgent: 토큰 ${name} 를 지웠습니다(VS Code SecretStorage).`);
    }),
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

  return { sessions, chat: view, approvals, statusBar, secrets, settings, inline, suggestAgentsMd: suggest };
}

export function deactivate(): void {
  // Sessions 는 context.subscriptions 로 정리된다(코어에 shutdown)
}

const RETRY = "다시 시도";
const STOP = "작업 중지";

/** 모델 서버 장애로 멈춘 작업(PRD 7.7). 알림을 닫으면 중지로 본다. 작업을 취소하면(토큰) 알림 답을 기다리지 않는다 */
const SEND_EXTERNAL = "보내기 허용";

/**
 * 처음 외부(상용) 공급자로 보내기 전(5단계 M32): 모달 확인. 닫으면 보내지 않는다.
 * 답은 코어가 사용자 데이터 폴더에 남긴다(이 프로젝트·공급자는 다시 묻지 않는다).
 */
async function askExternalConsent(
  folder: vscode.WorkspaceFolder,
  params: { modelId: string; model: string; provider: string; redaction: boolean },
  token: vscode.CancellationToken | { isCancellationRequested: boolean; onCancellationRequested: (cb: () => void) => unknown },
): Promise<{ allow: boolean }> {
  const cancelled = new Promise<undefined>((resolve) => token.onCancellationRequested(() => resolve(undefined)));
  const filter = params.redaction ? "켜짐" : "없음";
  const choice = await Promise.race([
    vscode.window.showWarningMessage(
      `CodeAgent(${folder.name}): 이 프로젝트의 코드를 외부 모델로 처음 보냅니다.`,
      {
        modal: true,
        detail: [
          `모델: ${params.modelId} (${params.model})`,
          `공급자: ${params.provider}`,
          `비밀값 필터: ${filter}`,
          "",
          "허용하면 이 프로젝트·공급자는 다시 묻지 않습니다(codeagent model deny 로 거둘 수 있습니다).",
        ].join("\n"),
      },
      SEND_EXTERNAL,
    ),
    cancelled,
  ]);
  return { allow: choice === SEND_EXTERNAL };
}

async function askModelPaused(
  folder: vscode.WorkspaceFolder,
  params: { code: string; message: string },
  token: vscode.CancellationToken | { isCancellationRequested: boolean; onCancellationRequested: (cb: () => void) => unknown },
): Promise<{ resume: boolean }> {
  const cancelled = new Promise<undefined>((resolve) => token.onCancellationRequested(() => resolve(undefined)));
  const choice = await Promise.race([
    vscode.window.showWarningMessage(
      `CodeAgent(${folder.name}): 모델 서버에 닿지 못해 작업을 멈췄습니다(${params.code}) — ${params.message}. 대화와 체크포인트는 그대로입니다. 서버·연결을 확인한 뒤 다시 시도하세요.`,
      RETRY,
      STOP,
    ),
    cancelled,
  ]);
  return { resume: choice === RETRY };
}
