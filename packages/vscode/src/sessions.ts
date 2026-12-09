/**
 * 작업 영역 폴더마다 코어 세션 하나(3단계 계획 M18). 코어는 처음 쓸 때 띄운다(편집기 시작을 느리게 하지 않는다).
 */
import { existsSync } from "node:fs";
import path from "node:path";
import * as vscode from "vscode";
import { coreEnv, type CoreHost, type CoreListeners } from "./core/core-client.js";
import { CoreSupervisor } from "./core/supervisor.js";

export interface SessionsOptions {
  context: vscode.ExtensionContext;
  log: vscode.LogOutputChannel;
  host: (folder: vscode.WorkspaceFolder) => CoreHost;
  listeners: (folder: vscode.WorkspaceFolder) => CoreListeners;
  /** 시험용: 코어 환경변수에 더할 값 */
  extraEnv?: Record<string, string>;
}

export class Sessions implements vscode.Disposable {
  private readonly map = new Map<string, CoreSupervisor>();

  constructor(private readonly options: SessionsOptions) {}

  /** 코어 서버 번들 위치 */
  get serverPath(): string {
    return path.join(this.options.context.extensionPath, "out", "server.mjs");
  }

  for(folder: vscode.WorkspaceFolder): CoreSupervisor {
    const key = folder.uri.toString();
    let sup = this.map.get(key);
    if (sup === undefined) {
      const ext = this.options.context.extension;
      const mingit = path.join(this.options.context.extensionPath, "mingit");
      const extra: Record<string, string> = { ...(existsSync(mingit) ? { CODEAGENT_MINGIT: mingit } : {}), ...this.options.extraEnv };
      const log = this.options.log;
      const outer = this.options.listeners(folder);
      sup = new CoreSupervisor({
        client: {
          serverPath: this.serverPath,
          execPath: process.execPath,
          env: coreEnv(process.env, extra),
          projectRoot: folder.uri.fsPath,
          trusted: vscode.workspace.isTrusted,
          host: this.options.host(folder),
          client: { name: "vscode", version: String((ext.packageJSON as { version?: unknown }).version ?? "") },
        },
        listeners: {
          ...outer,
          onLog: (line) => {
            log.info(`[${folder.name}] ${line}`);
            outer.onLog?.(line);
          },
          onExit: (info) => {
            if (!info.expected) log.error(`[${folder.name}] 코어 종료: ${String(info.code ?? info.signal)}`);
            outer.onExit?.(info);
          },
        },
        askRestart: async (reason) =>
          (await vscode.window.showErrorMessage(`CodeAgent: ${reason}. 다시 시작할까요?`, "다시 시작", "아니요")) === "다시 시작",
      });
      this.map.set(key, sup);
    }
    return sup;
  }

  /** 이미 만든 코어 감독자(없으면 만들지 않는다) */
  existing(folder: vscode.WorkspaceFolder): CoreSupervisor | undefined {
    return this.map.get(folder.uri.toString());
  }

  all(): CoreSupervisor[] {
    return [...this.map.values()];
  }

  /** 폴더가 작업 영역에서 빠지면 그 코어를 끝낸다 */
  async remove(folder: vscode.WorkspaceFolder): Promise<void> {
    const key = folder.uri.toString();
    const sup = this.map.get(key);
    this.map.delete(key);
    await sup?.dispose();
  }

  async restartAll(trusted?: boolean): Promise<void> {
    await Promise.all(this.all().filter((s) => s.current() !== undefined).map((s) => s.restart(trusted)));
  }

  dispose(): void {
    for (const sup of this.map.values()) void sup.dispose();
    this.map.clear();
  }
}

/** 명령의 대상 폴더: 활성 편집기의 폴더 → 하나뿐인 폴더 → 고르기 */
export async function pickFolder(preferred?: vscode.WorkspaceFolder): Promise<vscode.WorkspaceFolder | undefined> {
  if (preferred !== undefined) return preferred;
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) {
    void vscode.window.showWarningMessage("CodeAgent: 폴더를 먼저 여세요.");
    return undefined;
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  const owner = active === undefined ? undefined : vscode.workspace.getWorkspaceFolder(active);
  if (owner !== undefined) return owner;
  if (folders.length === 1) return folders[0];
  return vscode.window.showWorkspaceFolderPick({ placeHolder: "CodeAgent 가 작업할 폴더" });
}
