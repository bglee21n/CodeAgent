/**
 * CodeAgent VS Code 확장(3단계). 확장은 화면만 맡고, 에이전트는 폴더마다 띄우는 코어 프로세스가 한다(PRD 4장).
 * 이 패키지는 @codeagent/core 를 import 하지 않는다(ESLint 가 막는다) — 코어와는 @codeagent/protocol 메시지로만.
 */
import type { ApprovalResponse } from "@codeagent/protocol";
import * as vscode from "vscode";
import { Sessions, pickFolder } from "./sessions.js";

/** 시험이 쓰는 확장 API(activate 의 반환값) */
export interface CodeAgentApi {
  sessions: Sessions;
}

export function activate(context: vscode.ExtensionContext): CodeAgentApi {
  const log = vscode.window.createOutputChannel("CodeAgent", { log: true });
  context.subscriptions.push(log);

  const sessions = new Sessions({
    context,
    log,
    host: () => ({
      // 승인 화면(M20) 전까지의 기본: 모달로 묻는다
      approve: async ({ request }): Promise<ApprovalResponse> => {
        const pick = await vscode.window.showWarningMessage(
          `CodeAgent 승인 요청: ${request.tool} (${request.grade})`,
          { modal: true, detail: request.reason ?? "" },
          "승인",
        );
        return { approved: pick === "승인" };
      },
    }),
    listeners: () => ({}),
  });
  context.subscriptions.push(sessions);
  context.subscriptions.push(
    vscode.workspace.onDidChangeWorkspaceFolders((e) => {
      for (const folder of e.removed) void sessions.remove(folder);
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand("codeagent.showLog", () => log.show()),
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

  return { sessions };
}

export function deactivate(): void {
  // Sessions 는 context.subscriptions 로 정리된다
}
