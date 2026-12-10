/**
 * 설정 화면(3단계 계획 M22): 편집기 영역의 웹뷰 패널 하나. 범위(사용자·워크스페이스)를 고르고 키 하나씩 저장한다.
 * - 검증은 코어(config/validate) — 좁히기 규칙을 확장에 복제하지 않는다.
 * - 사용자 범위는 코어가 %APPDATA%\CodeAgent\settings.json 에 쓴다(config/update).
 * - 워크스페이스 범위는 VS Code 설정 API 로 .vscode/settings.json 에 쓴다(주석 보존). 코어가 같은 파일을 읽는다.
 * 비밀값 칸은 없다 — 이름은 설정에, 값은 로그인 명령으로 SecretStorage 에.
 */
import { randomBytes } from "node:crypto";
import {
  Methods,
  type AgentsMdInitResult,
  type ConfigDescribeResult,
  type ConfigValidateResult,
  type SettingField,
  type SettingScope,
  type TemplateListResult,
  type TemplatePrepareResult,
} from "@codeagent/protocol";
import * as vscode from "vscode";
import type { ChatView, FolderView } from "../chat-view.js";
import type { CoreClient } from "../core/core-client.js";
import type { Secrets } from "../host/secrets.js";
import { isFromSettings, parseInput, type FromSettings, type LoginInfo, type SettingsValidation, type ToSettings } from "../model/settings-form.js";

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class SettingsPanel implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private folder: FolderView | undefined;
  private scope: SettingScope = "user";
  private described: ConfigDescribeResult | undefined;
  private templates: TemplateListResult | undefined;
  private issues: Record<string, string[]> = {};
  private saved: string[] = [];
  private error: string | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly chat: ChatView,
    private readonly secrets: Secrets,
  ) {}

  async open(): Promise<void> {
    const v = this.chat.current();
    if (v === undefined) {
      void vscode.window.showInformationMessage("CodeAgent: 작업 폴더를 먼저 여세요.");
      return;
    }
    this.folder = v;
    if (this.panel === undefined) {
      const media = vscode.Uri.joinPath(this.context.extensionUri, "media");
      const scripts = vscode.Uri.joinPath(this.context.extensionUri, "out", "webview");
      this.panel = vscode.window.createWebviewPanel("codeagent.settings", "CodeAgent 설정", vscode.ViewColumn.Active, {
        enableScripts: true,
        localResourceRoots: [media, scripts],
        retainContextWhenHidden: false,
      });
      const webview = this.panel.webview;
      const nonce = randomBytes(16).toString("base64");
      const css = webview.asWebviewUri(vscode.Uri.joinPath(media, "settings.css"));
      const js = webview.asWebviewUri(vscode.Uri.joinPath(scripts, "settings.js"));
      const csp = `default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';`;
      webview.html = `<!DOCTYPE html>
<html lang="ko"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0"><link rel="stylesheet" href="${css.toString()}"></head>
<body><div id="app"></div><script nonce="${nonce}" src="${js.toString()}"></script></body></html>`;
      this.disposables.push(
        webview.onDidReceiveMessage((m: unknown) => {
          if (isFromSettings(m)) void this.onMessage(m);
        }),
      );
      this.panel.onDidDispose(() => (this.panel = undefined));
    } else {
      this.panel.reveal();
    }
    await this.refresh();
  }

  private async core(): Promise<CoreClient> {
    if (this.folder === undefined) throw new Error("폴더가 없습니다");
    return this.chat.ensureCore(this.folder);
  }

  async refresh(): Promise<void> {
    try {
      const core = await this.core();
      this.described = await core.request<ConfigDescribeResult>(Methods.configDescribe, {});
      this.templates = await core.request<TemplateListResult>(Methods.templateList, {});
      this.error = undefined;
    } catch (error) {
      this.error = `설정을 읽지 못했습니다: ${message(error)}`;
    }
    await this.post();
  }

  private async logins(): Promise<LoginInfo[]> {
    const models = this.folder?.settings?.models ?? [];
    const out: LoginInfo[] = [];
    for (const m of models) {
      if (m.secret === undefined) continue;
      out.push({ model: m.id, label: m.label ?? m.id, secret: m.secret, stored: await this.secrets.has(m.secret) });
    }
    return out;
  }

  private async post(): Promise<void> {
    if (this.panel === undefined || this.folder === undefined) return;
    const d = this.described;
    const state: ToSettings = {
      type: "state",
      folder: this.folder.folder.name,
      scope: this.scope,
      trusted: d?.trusted ?? vscode.workspace.isTrusted,
      userFile: d?.userFile ?? "",
      workspaceFile: d?.workspaceFile ?? "",
      fields: d?.fields ?? [],
      logins: await this.logins(),
      templates: (this.templates?.templates ?? []).map((t) => ({ name: t.name, overridden: t.overridden })),
      patterns: (this.templates?.patterns ?? []).map((p) => ({ name: p.name, title: p.title, overridden: p.overridden })),
      issues: this.issues,
      ...(this.saved.length === 0 ? {} : { saved: this.saved }),
      ...(this.error === undefined ? {} : { error: this.error }),
    };
    this.saved = [];
    void this.panel.webview.postMessage(state);
  }

  private field(key: string): SettingField | undefined {
    return this.described?.fields.find((f) => f.key === key);
  }

  /** 입력 글 → 값(빈 글은 그 범위에서 지우기). 모양이 틀리면 문제 */
  private valueOf(key: string, text: string): { ok: true; value: unknown } | { ok: false; issues: string[] } {
    const field = this.field(key);
    if (field === undefined) return { ok: false, issues: [`모르는 설정: ${key}`] };
    if (text.trim() === "" && field.kind !== "list") return { ok: true, value: undefined };
    const parsed = parseInput(field, text);
    return parsed.ok ? { ok: true, value: parsed.value } : { ok: false, issues: [parsed.error] };
  }

  /** 고치는 중 검증 — 저장하지 않고 문제만 돌려준다 */
  private async validate(key: string, text: string): Promise<void> {
    const parsed = this.valueOf(key, text);
    let issues: string[];
    if (!parsed.ok) issues = parsed.issues;
    else {
      try {
        const core = await this.core();
        const check = await core.request<ConfigValidateResult>(Methods.configValidate, { scope: this.scope, key, ...(parsed.value === undefined ? {} : { value: parsed.value }) });
        issues = check.issues;
      } catch (error) {
        issues = [message(error)];
      }
    }
    const m: SettingsValidation = { type: "validation", key, issues };
    void this.panel?.webview.postMessage(m);
  }

  /** 아래 저장 막대: 차례로 저장하고 한 번 다시 읽는다 */
  private async saveAll(items: ReadonlyArray<{ key: string; text: string }>): Promise<void> {
    for (const item of items) {
      const parsed = this.valueOf(item.key, item.text);
      if (!parsed.ok) {
        this.issues = { ...this.issues, [item.key]: parsed.issues };
        continue;
      }
      if (await this.save(item.key, parsed.value, false)) this.saved.push(item.key);
    }
    await this.refresh();
  }

  /** 키 하나 저장(value 가 undefined 면 그 범위에서 지운다) */
  async save(key: string, value: unknown, refresh = true): Promise<boolean> {
    const v = this.folder;
    if (v === undefined) return false;
    try {
      const core = await this.core();
      const check = await core.request<ConfigValidateResult>(Methods.configValidate, { scope: this.scope, key, ...(value === undefined ? {} : { value }) });
      if (!check.ok) {
        this.issues = { ...this.issues, [key]: check.issues };
        if (refresh) await this.post();
        return false;
      }
      if (this.scope === "user") {
        await core.request(Methods.configUpdate, { scope: "user", key, ...(value === undefined ? {} : { value }) });
      } else {
        // VS Code 가 .vscode/settings.json 에 "codeagent.<키>" 로 쓴다(선언한 키만 — package.json contributes.configuration)
        await vscode.workspace.getConfiguration("codeagent", v.folder.uri).update(key, value, vscode.ConfigurationTarget.WorkspaceFolder);
      }
      const rest = { ...this.issues };
      delete rest[key];
      this.issues = rest;
      if (refresh) await this.refresh();
      return true;
    } catch (error) {
      this.issues = { ...this.issues, [key]: [message(error)] };
      if (refresh) await this.post();
      return false;
    }
  }

  private async onMessage(m: FromSettings): Promise<void> {
    switch (m.type) {
      case "ready":
        await this.post();
        return;
      case "scope":
        this.scope = m.scope;
        this.issues = {};
        await this.post();
        return;
      case "save": {
        const field = this.field(m.key);
        if (field === undefined) return;
        if (m.text.trim() === "" && field.kind !== "list") {
          await this.save(m.key, undefined);
          return;
        }
        const parsed = parseInput(field, m.text);
        if (!parsed.ok) {
          this.issues = { ...this.issues, [m.key]: [parsed.error] };
          await this.post();
          return;
        }
        await this.save(m.key, parsed.value);
        return;
      }
      case "reset":
        await this.save(m.key, undefined);
        return;
      case "saveAll":
        await this.saveAll(m.items);
        return;
      case "validate":
        await this.validate(m.key, m.text);
        return;
      case "openFile": {
        const file = this.scope === "user" ? this.described?.userFile : this.described?.workspaceFile;
        if (file !== undefined && file !== "") await vscode.window.showTextDocument(vscode.Uri.file(file)).then(undefined, (e: unknown) => vscode.window.showErrorMessage(`CodeAgent: 파일을 열지 못했습니다 — ${message(e)}`));
        return;
      }
      case "login":
        await vscode.commands.executeCommand("codeagent.login", m.model);
        await this.post();
        return;
      case "logout":
        await this.secrets.remove(m.secret);
        await this.post();
        return;
      case "editTemplate":
        await this.editTemplate(m.name, m.kind);
        return;
      case "initAgentsMd":
        await this.initAgentsMd();
        return;
    }
  }

  async editTemplate(name: string, kind?: "nexacro-pattern"): Promise<void> {
    try {
      const core = await this.core();
      const prepared = await core.request<TemplatePrepareResult>(Methods.templatePrepare, kind === undefined ? { name } : { name, kind });
      await vscode.window.showTextDocument(vscode.Uri.file(prepared.file));
      if (kind === "nexacro-pattern") {
        if (prepared.created) void vscode.window.showInformationMessage(`CodeAgent: 넥사크로 패턴(${name}) 사용자 파일을 만들었습니다. 저장하면 다음 작업부터 nexacro_pattern 이 이 내용을 꺼냅니다.`);
      } else if (prepared.created) void vscode.window.showInformationMessage(`CodeAgent: 내장 템플릿으로 사용자 템플릿(${name})을 만들었습니다. 저장하면 다음 AGENTS.md 만들기부터 씁니다.`);
      await this.refresh();
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 템플릿을 열지 못했습니다 — ${message(error)}`);
    }
  }

  async initAgentsMd(folder?: FolderView): Promise<void> {
    const v = folder ?? this.folder ?? this.chat.current();
    if (v === undefined) return;
    try {
      const core = await this.chat.ensureCore(v);
      await this.chat.reveal();
      // 파일마다 approval/request 가 와서 diff 승인 화면(M20)이 열린다
      const result = await core.request<AgentsMdInitResult>(Methods.agentsMdInit, {});
      const text =
        result.drafts === 0
          ? "루트와 모든 서브 프로젝트에 AGENTS.md 가 있습니다."
          : `AGENTS.md ${result.written.length}개를 만들었습니다(초안 ${result.drafts}개${result.skipped.length > 0 ? `, 건너뜀 ${result.skipped.join(", ")}` : ""}).`;
      void vscode.window.showInformationMessage(`CodeAgent: ${text}`);
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: AGENTS.md 를 만들지 못했습니다 — ${message(error)}`);
    }
  }

  dispose(): void {
    this.panel?.dispose();
    for (const d of this.disposables) d.dispose();
  }
}
