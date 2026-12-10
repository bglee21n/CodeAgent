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
  type ConfigModelAddResult,
  type ConfigModelListResult,
  type ConfigModelRemoveResult,
  type ModelCheckResult,
  type UsageSummaryResult,
  type McpTestResult,
  type ProjectStatusResult,
  type QueueStatusResult,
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
import { describeCost, isFromSettings, parseInput, type FromSettings, type LoginInfo, type ModelCard, type SettingsValidation, type ToSettings } from "../model/settings-form.js";
import { parseCost } from "../host/models.js";

function queueLines(q: QueueStatusResult): string[] {
  if (q.kind === "unauthorized" || q.kind === "unreachable") return [q.message, ...q.lines];
  return q.lines.length > 0 ? q.lines : [q.kind === "not_gateway" ? "게이트웨이가 아닙니다(직접 접속 — 순번 없음)" : "대기 없음"];
}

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
  private registered: ConfigModelListResult["models"] = [];
  private checks: Record<string, ModelCheckResult | { running: true }> = {};
  private usage: UsageSummaryResult | undefined;
  private usageMonth: string | undefined;
  private formError: string | undefined;
  private project: ProjectStatusResult | undefined;
  private mcp: McpTestResult | { running: true } | undefined;
  private queues: Record<string, string[] | { running: true }> = {};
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
      this.registered = (await core.request<ConfigModelListResult>(Methods.configModelList, {})).models;
      this.usage = await core.request<UsageSummaryResult>(Methods.usageSummary, this.usageMonth === undefined ? {} : { month: this.usageMonth }).catch(() => undefined);
      this.project = await core.request<ProjectStatusResult>(Methods.projectStatus, {}).catch(() => undefined);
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

  /** 모델 카드: 사용자 설정의 연결 + 프로필·단가(사용자 파일 값)·예산·키 보관 여부 */
  private async cards(): Promise<ModelCard[]> {
    const raw = this.field("models")?.userValue ?? this.field("models")?.value;
    const rawList = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
    const summary = this.folder?.settings;
    const usable = new Set((summary?.models ?? []).map((m) => m.id));
    const plan = this.field("routing.plan")?.value;
    const out: ModelCard[] = [];
    for (const m of this.registered) {
      const entry = rawList.find((r) => r["id"] === m.id);
      const live = summary?.models.find((x) => x.id === m.id);
      const profile = typeof entry?.["profile"] === "string" ? entry["profile"] : live?.profile;
      const cost = describeCost(entry?.["cost"]);
      out.push({
        id: m.id,
        ...(m.label === undefined ? {} : { label: m.label }),
        model: m.model,
        baseUrl: m.baseUrl,
        api: m.api,
        external: m.external,
        ...(profile === undefined ? {} : { profile }),
        ...(live?.contextBudget === undefined ? {} : { contextBudget: live.contextBudget }),
        ...(cost === undefined ? {} : { cost }),
        ...(m.secret === undefined ? {} : { secret: m.secret, secretStored: await this.secrets.has(m.secret) }),
        isDefault: summary?.defaultModel === m.id,
        isPlan: plan === m.id,
        blocked: !usable.has(m.id),
      });
    }
    return out;
  }

  private async checkModel(id: string): Promise<void> {
    this.checks = { ...this.checks, [id]: { running: true } };
    await this.post();
    try {
      const core = await this.core();
      this.checks = { ...this.checks, [id]: await core.request<ModelCheckResult>(Methods.modelCheck, { id }) };
    } catch (error) {
      this.checks = { ...this.checks, [id]: { ok: false, model: id, ms: 0, error: message(error) } };
    }
    await this.post();
  }

  private async addModel(m: Extract<FromSettings, { type: "addModel" }>): Promise<void> {
    const cost = m.cost.trim() === "" ? undefined : parseCost(m.cost);
    if (m.cost.trim() !== "" && cost === undefined) {
      this.formError = "단가 형식: 입력 출력 [캐시 입력] 통화 — 예: 3 15 USD";
      await this.post();
      return;
    }
    let result: ConfigModelAddResult;
    try {
      const core = await this.core();
      result = await core.request<ConfigModelAddResult>(Methods.configModelAdd, {
        id: m.id.trim(),
        api: m.api,
        baseUrl: m.baseUrl.trim(),
        model: m.model.trim(),
        external: m.external,
        ...(cost === undefined ? {} : { cost }),
      });
    } catch (error) {
      this.formError = message(error);
      await this.post();
      return;
    }
    this.formError = undefined;
    if (result.secret !== undefined) {
      // 키는 웹뷰를 거치지 않는다 — VS Code 입력 창(가림)에서 받아 SecretStorage 에만
      const key = await vscode.window.showInputBox({
        title: `${result.id} — 인증 키`,
        prompt: `키(이름 ${result.secret})는 VS Code SecretStorage 에만 저장됩니다. 비우면 나중에 '로그인'으로 넣습니다.`,
        password: true,
        ignoreFocusOut: true,
      });
      if (key !== undefined && key.trim() !== "") await this.secrets.store(result.secret, key.trim());
    }
    void vscode.window.showInformationMessage(`CodeAgent: 모델 ${result.id} 를 더했습니다(프로필 ${result.profile}).${result.external ? " 외부 모델은 아래 '외부(상용) 모델'에서 허용해야 씁니다." : ""}`);
    await this.refresh();
  }

  private async removeModel(id: string): Promise<void> {
    const ok = await vscode.window.showWarningMessage(`모델 연결 ${id} 를 사용자 설정에서 지울까요?`, { modal: true, detail: "보관한 키도(다른 연결이 쓰지 않으면) 지웁니다." }, "지우기");
    if (ok !== "지우기") return;
    try {
      const core = await this.core();
      const result = await core.request<ConfigModelRemoveResult>(Methods.configModelRemove, { id });
      if (result.secret !== undefined && !result.secretInUse) await this.secrets.remove(result.secret);
      const rest = { ...this.checks };
      delete rest[id];
      this.checks = rest;
    } catch (error) {
      void vscode.window.showErrorMessage(`CodeAgent: 모델을 지우지 못했습니다 — ${message(error)}`);
    }
    await this.refresh();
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
      models: await this.cards(),
      checks: this.checks,
      ...(this.folder.settings?.policy === undefined ? {} : { policy: this.folder.settings.policy }),
      ...(this.usage === undefined ? {} : { usage: this.usage }),
      folderPath: this.folder.folder.uri.fsPath,
      ...(this.formError === undefined ? {} : { formError: this.formError }),
      ...(this.project === undefined ? {} : { project: this.project }),
      ...(this.mcp === undefined ? {} : { mcp: this.mcp }),
      queues: this.queues,
      display: this.chat.display,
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
      case "checkModel":
        await this.checkModel(m.id);
        return;
      case "addModel":
        await this.addModel(m);
        return;
      case "removeModel":
        await this.removeModel(m.id);
        return;
      case "usage":
        this.usageMonth = m.month;
        await this.refresh();
        return;
      case "openAgentsMd":
        await this.openAgentsMd(m.file);
        return;
      case "mcpTest":
        this.mcp = { running: true };
        await this.post();
        try {
          this.mcp = await (await this.core()).request<McpTestResult>(Methods.mcpTest, {});
        } catch (error) {
          this.mcp = { servers: [{ id: "(시험 실패)", disabled: false, tools: [], notices: [message(error)] }] };
        }
        await this.post();
        return;
      case "queue":
        this.queues = { ...this.queues, [m.model]: { running: true } };
        await this.post();
        try {
          const q = await (await this.core()).queueStatus(m.model);
          this.queues = { ...this.queues, [m.model]: queueLines(q) };
        } catch (error) {
          this.queues = { ...this.queues, [m.model]: [message(error)] };
        }
        await this.post();
        return;
      case "display":
        await this.chat.setDisplay(m.display);
        await this.post();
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

  /** AGENTS.md 열기 — 없으면 만들기(파일마다 diff 승인)를 권한다 */
  private async openAgentsMd(file: string): Promise<void> {
    const v = this.folder;
    if (v === undefined || file.split("/").includes("..")) return;
    const uri = vscode.Uri.joinPath(v.folder.uri, ...file.split("/"));
    try {
      await vscode.workspace.fs.stat(uri);
      await vscode.window.showTextDocument(uri);
    } catch {
      const ok = await vscode.window.showInformationMessage(`${file} 이 없습니다. 이 폴더의 AGENTS.md 초안을 만들까요?(파일마다 diff 승인)`, "초안 만들기");
      if (ok === "초안 만들기") await this.initAgentsMd(v);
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
