/**
 * 비밀값(3단계 계획 M22): 게이트웨이 토큰은 VS Code SecretStorage(context.secrets)에만 둔다.
 * 코어는 작업을 시작할 때 secret/get 으로 묻고 값을 메모리에만 둔다. 확장은 값을 로그·화면·설정 파일에 내지 않는다.
 */
import type { AuthCheckResult, SecretGetParams, SecretGetResult, SecretLegacyResult } from "@codeagent/protocol";
import { Methods } from "@codeagent/protocol";
import * as vscode from "vscode";
import type { CoreClient } from "../core/core-client.js";

const KEY_PREFIX = "codeagent.secret.";

export function secretKey(name: string): string {
  return `${KEY_PREFIX}${name}`;
}

export class Secrets {
  /** CLI 토큰 가져오기를 이미 물은 이름(창마다 한 번) */
  private readonly offered = new Set<string>();

  constructor(
    private readonly storage: vscode.SecretStorage,
    private readonly log: vscode.LogOutputChannel,
  ) {}

  async has(name: string): Promise<boolean> {
    return (await this.storage.get(secretKey(name))) !== undefined;
  }

  async store(name: string, value: string): Promise<void> {
    await this.storage.store(secretKey(name), value);
  }

  async remove(name: string): Promise<void> {
    await this.storage.delete(secretKey(name));
  }

  /** 코어의 secret/get. 없는 값은 null — 그리고 CLI 에 저장된 토큰이 있으면 가져오기를 한 번 제안한다(작업 시작을 막지 않는다) */
  async get(params: SecretGetParams, core: () => CoreClient | undefined): Promise<SecretGetResult> {
    const values: Record<string, string | null> = {};
    const missing: string[] = [];
    for (const name of params.names) {
      const value = await this.storage.get(secretKey(name));
      values[name] = value ?? null;
      if (value === undefined && !this.offered.has(name)) missing.push(name);
    }
    if (missing.length > 0) void this.offerLegacy(missing, core);
    return { values };
  }

  /** CLI(codeagent login)가 DPAPI 에 넣어 둔 토큰을 SecretStorage 로 가져온다. 가져온 뒤 CLI 파일은 그대로 둔다 */
  async offerLegacy(names: string[], core: () => CoreClient | undefined, ask = true): Promise<number> {
    for (const n of names) this.offered.add(n);
    const client = core();
    if (client === undefined) return 0;
    let found: SecretLegacyResult;
    try {
      found = await client.request<SecretLegacyResult>(Methods.secretLegacy, { names });
    } catch (error) {
      this.log.warn(`CLI 토큰 확인 실패: ${error instanceof Error ? error.message : String(error)}`);
      return 0;
    }
    const available = Object.entries(found.values).filter((e): e is [string, string] => e[1] !== null);
    if (available.length === 0) return 0;
    if (ask) {
      const choice = await vscode.window.showInformationMessage(
        `CodeAgent: CLI 에 저장된 게이트웨이 토큰이 있습니다(${available.map(([n]) => n).join(", ")}). VS Code 에 가져올까요?`,
        "가져오기",
        "아니요",
      );
      if (choice !== "가져오기") return 0;
    }
    for (const [name, value] of available) await this.store(name, value);
    this.log.info(`CLI 토큰을 가져왔습니다: ${available.map(([n]) => n).join(", ")}`);
    return available.length;
  }

  /**
   * 게이트웨이 로그인: 토큰을 입력받아 코어가 순번 경로로 확인한 뒤 저장한다.
   * @returns 저장했으면 true
   */
  async login(core: CoreClient, model: { id: string; label?: string; secret: string; external?: boolean }): Promise<boolean> {
    const imported = await this.offerLegacy([model.secret], () => core, true);
    if (imported > 0) return true;
    const token = await vscode.window.showInputBox({
      title: `게이트웨이 로그인 — ${model.label ?? model.id}`,
      prompt: `토큰(이름 ${model.secret})을 붙여 넣으세요. VS Code 의 SecretStorage 에만 저장됩니다.`,
      password: true,
      ignoreFocusOut: true,
    });
    if (token === undefined || token.trim() === "") return false;
    // 외부(상용) 공급자에는 확인 요청을 보내지 않는다(M34) — 첫 작업에서 확인된다
    if (model.external === true) {
      await this.store(model.secret, token.trim());
      void vscode.window.showInformationMessage(`CodeAgent: 키를 저장했습니다(${model.label ?? model.id}). 첫 작업에서 확인됩니다.`);
      return true;
    }
    let check: AuthCheckResult;
    try {
      check = await core.request<AuthCheckResult>(Methods.authCheck, { model: model.id, token: token.trim() });
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 토큰을 확인하지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
    if (check.kind === "unauthorized") {
      void vscode.window.showErrorMessage(`CodeAgent: ${check.lines.join(" ")}`);
      return false;
    }
    if (check.kind !== "gateway") {
      const ok = await vscode.window.showWarningMessage(`CodeAgent: 토큰을 확인하지 못했습니다 — ${check.lines.join(" ")}`, { modal: true }, "그래도 저장");
      if (ok !== "그래도 저장") return false;
    }
    await this.store(model.secret, token.trim());
    void vscode.window.showInformationMessage(`CodeAgent: 로그인했습니다(${model.label ?? model.id}).${check.kind === "gateway" ? ` ${check.lines[0] ?? ""}` : ""}`);
    return true;
  }
}
