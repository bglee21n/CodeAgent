/**
 * 프로젝트 세션(3단계 계획 M17): 설정 층 읽기 → 모델 연결 → Agent 만들기 → 설정 감시를 한 곳에서 조립한다.
 * CLI(`codeagent run`)와 확장용 코어 서버가 같은 조립을 쓴다. 신뢰 여부·비밀값 읽기·승인자는 부르는 쪽이 넘긴다
 * (CLI 는 신뢰 목록·DPAPI·터미널, 서버는 Workspace Trust·SecretStorage·승인 화면).
 */
import { UsageLedger, type ModelMeter } from "../usage/ledger.js";
import type { EditorLsp } from "../tools/lsp-tools.js";
import { Agent, type BeforeWrite, type ModelFailureHandler, type TaskResult, type UsageGuard, type LiveModel } from "../agent/agent.js";
import type { TaskEvent } from "../agent/events.js";
import { newTaskId } from "../agent/log.js";
import { ExternalConsentStore, commercialAccess, providerOrigin } from "../config/commercial.js";
import { loadLayers, workspaceSettingsFile, type EffectiveSettings } from "../config/layers.js";
import { SettingsError, resolveModel, type ResolvedModel } from "../config/load.js";
import { REASONING_LEVELS, type ReasoningLevel, type Settings } from "../config/schema.js";
import { SettingsWatcher } from "../config/watch.js";
import type { OpenAICompatibleProvider, ProviderDeps } from "../model/openai.js";
import { createProvider } from "../model/provider.js";
import { agentDirs, settingsFile, type AgentDirs } from "../paths.js";
import type { Approver } from "../policy/gate.js";
import { McpHub } from "../mcp/hub.js";
import { SecretStore, secretsDir } from "../secrets/store.js";
import type { Mode } from "../policy/table.js";
import type { CommandParser } from "../shell/ps-parser.js";
import { ProjectFs } from "../fs/project-fs.js";
import { openVcs } from "../vcs/open.js";
import { DEFAULT_ATTACHMENT_CHARS, renderAttachments, type Attachment, type RenderedAttachments } from "./attachments.js";
import { INLINE_EDIT_MAX_CHARS, extractReplacement, inlineEditMessages, type InlineEditRequest } from "./inline-edit.js";
import { callCost } from "../model/cost.js";
import { projectId } from "../paths.js";
import { detectSubprojects } from "../project/subprojects.js";
import { readAgentsMdAt } from "../project/agents-md.js";
import { AGENTS_MD_TOTAL_CHARS } from "../config/schema.js";
import { loadNexacroIndex } from "../nexacro/index-store.js";
import { mcpToolName } from "../mcp/hub.js";
import { AGENTS_MD_FILE_CHARS } from "../config/schema.js";
import { applyRuleCandidate, ruleTargets, type ApplyRuleResult } from "../rules/apply.js";
import type { RuleCandidate } from "../rules/candidates.js";
import { proposeRules, type ProposeRulesResult } from "../rules/propose.js";

export interface ProjectSessionOptions {
  /** 실제 경로로 푼 프로젝트 폴더 */
  projectRoot: string;
  /** 신뢰하지 않으면 워크스페이스 설정을 읽지 않고 읽기 전용(PRD 7.6) */
  trusted: boolean;
  approver: Approver;
  dirs?: AgentDirs;
  /** 모델 제공자 의존성(비밀값 읽기 포함). 기본: 사용자 데이터 폴더의 DPAPI 보관소 */
  providerDeps?: ProviderDeps;
  /** 작업 이벤트 */
  onEvent?: (event: TaskEvent) => void;
  /** 설정 파일을 다시 읽었다(작업이 없을 때도). 실패하면 error 와 함께 직전 설정을 유지한다 */
  onReload?: (change: SettingsReload) => void;
  /** 설정 파일 감시(기본 true) */
  watch?: boolean;
  watchIntervalMs?: number;
  gitExe?: string;
  commandParser?: CommandParser;
  /** 파일 도구가 쓰기 직전 편집기 상태를 묻는다(확장 모드, 3단계 M23). CLI 는 없다 */
  beforeWrite?: BeforeWrite;
  /** 편집기 언어 기능(확장, 4단계 M27) */
  lsp?: EditorLsp;
  /** 모델 서버 장애 시 일시 정지하고 묻는다(PRD 7.7). 없으면 작업이 failed 로 끝난다 */
  onModelFailure?: ModelFailureHandler;
  /**
   * 이 프로젝트에서 외부(상용) 공급자로 처음 보내기 전에 묻는다(5단계 M32). 답은 사용자 데이터 폴더에 남아
   * 같은 프로젝트·공급자는 다시 묻지 않는다. 없으면 확인받지 않은 외부 모델로는 작업을 시작하지 않는다(닫힌 쪽).
   */
  onExternalConsent?: ExternalConsentHandler;
}

export interface ExternalConsentRequest {
  projectRoot: string;
  modelId: string;
  model: string;
  /** 공급자 주소(origin) */
  provider: string;
  /** 외부 전송 비밀값 필터가 켜져 있는지(M33 부터 늘 켜짐 — 끄는 설정이 없다) */
  redaction: boolean;
}
export type ExternalConsentHandler = (request: ExternalConsentRequest, signal?: AbortSignal) => Promise<boolean>;

export interface SettingsReload {
  effective: EffectiveSettings;
  applied: string[];
  rejected: string[];
  error?: string;
}

export interface TaskRequest {
  goal: string;
  /** 없으면 세션에서 고른 모드, 그것도 없으면 설정의 policy.defaultMode(작업 중 설정이 바뀌면 따라간다) */
  mode?: Mode;
  /** 설정의 모델 연결 id. 없으면 세션에서 고른 모델 → defaultModel */
  model?: string;
  reasoning?: ReasoningLevel;
  maxSteps?: number;
  verify?: boolean;
  plan?: boolean;
}

export interface PreparedTask {
  taskId: string;
  goal: string;
  agent: Agent;
  model: ResolvedModel;
  mode: Mode;
  /** 모드를 지시(요청·세션 선택)로 정했다 — 설정 파일의 기본 모드 변경을 따르지 않는다 */
  modeFixed: boolean;
  /** 계획 모델(5단계 M36 routing.plan). 시작 전에 허용·확인·한도를 다시 본다 */
  planner?: ResolvedModel;
}

/** 세션에서 고른 값(상태바 전환, 3단계 M21). 설정 파일은 고치지 않는다 */
export interface SessionSelection {
  mode?: Mode;
  model?: string;
  reasoning?: ReasoningLevel;
}

/**
 * 고를 수 있는 모드(3단계 M21). 자동 모드는 설정이 허용하고(워크스페이스가 끌 수 있다) 신뢰한 폴더일 때만.
 * 화면은 이 목록만 보이고, 코어는 고르는 요청마다 다시 확인한다.
 */
export function allowedModes(settings: Settings, trusted: boolean): Mode[] {
  return settings.policy.allowAuto && trusted ? ["approve", "auto"] : ["approve"];
}

/** 모델 프로필이 지원하는 추론 강도 */
export function reasoningLevels(model: ResolvedModel): ReasoningLevel[] {
  return REASONING_LEVELS.filter((level) => model.profile.reasoning.levels[level] !== undefined);
}

function modelLabel(model: ResolvedModel): string {
  return `${model.connection.id} (${model.connection.model})`;
}

/** 모델 연결 → 계량 정보(M35) */
export function meterOf(model: ResolvedModel): ModelMeter {
  const c = model.connection;
  return { id: c.id, external: c.external, ...(c.cost === undefined ? {} : { cost: c.cost }) };
}

export interface ProjectStatus {
  agentsMd: {
    files: Array<{ dir: string; file: string; languages: string[]; exists: boolean; ignored: boolean; chars: number }>;
    fileLimit: number;
    totalLimit: number;
    total: number;
  };
  nexacro: { project: boolean; indexed: boolean; createdAt?: string; files?: number; roots?: string[] };
}

export class ProjectSession {
  private current: EffectiveSettings;
  private readonly watcher: SettingsWatcher | undefined;
  private readonly userFile: string;
  private readonly dirs: AgentDirs;
  private selection: SessionSelection = {};
  private active: { agent: Agent; modeFixed: boolean; model: string; abort: AbortController } | undefined;
  private closed = false;
  /** MCP 서버(4단계 M26) — 첫 작업에서 띄우고 세션이 닫히면 끝낸다 */
  private mcpHub: McpHub | undefined;

  /** 설정을 읽는다. 사용자 설정이 깨졌으면 SettingsError */
  constructor(private readonly options: ProjectSessionOptions) {
    this.dirs = options.dirs ?? agentDirs();
    this.userFile = settingsFile(this.dirs);
    this.current = this.load();
    if (options.watch ?? true) {
      const files = options.trusted ? [this.userFile, workspaceSettingsFile(options.projectRoot)] : [this.userFile];
      this.watcher = new SettingsWatcher(files, () => this.reload(), options.watchIntervalMs === undefined ? {} : { intervalMs: options.watchIntervalMs });
    }
  }

  get projectRoot(): string {
    return this.options.projectRoot;
  }

  get trusted(): boolean {
    return this.options.trusted;
  }

  get effective(): EffectiveSettings {
    return this.current;
  }

  get running(): boolean {
    return this.active !== undefined;
  }

  get chosen(): Readonly<SessionSelection> {
    return this.selection;
  }

  /** 모델 고르기. 상용 정책이 걸러 낸 모델이면 그 이유를 알린다 */
  private resolve(settings: Settings, id?: string, effective: EffectiveSettings = this.current): ResolvedModel {
    const wanted = id ?? settings.defaultModel;
    const commercial = effective.commercial;
    if (commercial !== undefined && !commercial.access.allowed && (commercial.blocked.includes(wanted) || settings.models.length === 0)) {
      const which = commercial.blocked.includes(wanted) ? `${wanted}: ` : "";
      throw new SettingsError("모델 선택", [`${which}외부(상용) 모델 — ${commercial.access.message}`]);
    }
    return resolveModel(settings, id);
  }

  private get consents(): ExternalConsentStore {
    return new ExternalConsentStore(this.dirs.dataDir);
  }

  /** 외부 모델이면 지금 설정으로 다시 허용을 보고, 처음이면 확인을 받는다. 안 되면 SettingsError */
  /**
   * 계획 모델 고르기(5단계 M36). 결정론적: routing.plan 하나. 계획을 세우지 않거나 같은 모델이면 없음.
   * 허용 정책(M32)으로 빠졌거나 키가 없으면 작업 모델로 계획하고 알린다(작업을 실패시키지 않는다).
   */
  private routePlanner(settings: Settings, model: ResolvedModel, plan: boolean): { planner?: { model: ResolvedModel; live: LiveModel }; notice?: string } {
    const id = settings.routing.plan;
    if (id === undefined || !plan || id === model.connection.id) return {};
    try {
      const planner = this.resolve(settings, id);
      const provider = createProvider(planner, settings, process.env, this.options.providerDeps);
      return { planner: { model: planner, live: { provider, profile: planner.profile, modelLabel: modelLabel(planner), meter: meterOf(planner) } } };
    } catch (error) {
      const reason = error instanceof SettingsError ? error.issues.join("; ") : error instanceof Error ? error.message : String(error);
      return { notice: `계획 모델 ${id} 를 쓰지 않고 ${model.connection.id} 로 계획합니다 — ${reason}` };
    }
  }

  /** 호출량 장부(M35) — 사용자 데이터 폴더, CLI·확장·평가가 같은 파일 */
  get ledger(): UsageLedger {
    return new UsageLedger(this.dirs.dataDir);
  }

  /** 월 한도는 작업 중에도 지금 설정을 본다(설정을 내리면 다음 호출부터) */
  private usageGuard(): UsageGuard {
    const ledger = this.ledger;
    return {
      check: (meter) => ledger.check(meter, this.current.settings.commercial.monthlyLimit),
      record: (entry) => ledger.record(entry),
    };
  }

  private async ensureExternal(model: ResolvedModel, signal?: AbortSignal): Promise<void> {
    if (!model.connection.external) return;
    // 월 한도(M35): 닿았으면 묻기 전에 막는다
    const blocked = this.ledger.check(meterOf(model), this.current.settings.commercial.monthlyLimit);
    if (blocked !== undefined) throw new SettingsError("모델 선택", [blocked]);
    const access = commercialAccess(this.current.settings, { projectRoot: this.options.projectRoot, trusted: this.options.trusted });
    if (!access.allowed || !this.current.settings.models.some((m) => m.id === model.connection.id)) {
      throw new SettingsError("모델 선택", [`${model.connection.id}: 외부(상용) 모델 — ${access.allowed ? "설정에서 빠졌습니다" : access.message}`]);
    }
    const store = this.consents;
    if (store.has(this.options.projectRoot, model.connection)) return;
    const ask = this.options.onExternalConsent;
    if (ask === undefined) {
      throw new SettingsError("모델 선택", [`${model.connection.id}: 이 프로젝트에서 외부 모델로 처음 보내려면 확인이 필요한데 물을 화면이 없습니다(대화형 터미널이나 VS Code 에서 한 번 시작하세요)`]);
    }
    const ok = await ask(
      { projectRoot: this.options.projectRoot, modelId: model.connection.id, model: model.connection.model, provider: providerOrigin(model.connection), redaction: true },
      signal,
    );
    if (!ok) throw new SettingsError("모델 선택", [`${model.connection.id}: 외부 모델로 보내는 것을 확인하지 않아 작업을 시작하지 않았습니다`]);
    store.add(this.options.projectRoot, model.connection);
  }

  private load(): EffectiveSettings {
    return loadLayers({ userFile: this.userFile, projectRoot: this.options.projectRoot, trusted: this.options.trusted });
  }

  /**
   * 설정 파일을 다시 읽는다(PRD 7.6). 작업 중이면 다음 도구 호출부터 반영하고, 모드를 정하지 않은 작업은
   * 설정의 기본 모드를 따른다. 파일이 깨졌으면 직전 설정을 유지하고 알린다.
   */
  reload(): void {
    if (this.closed) return;
    let next: EffectiveSettings;
    try {
      next = this.load();
    } catch (error) {
      const message = error instanceof SettingsError ? error.message : String(error);
      this.active?.agent.reportConfigError(message);
      this.options.onReload?.({ effective: this.current, applied: [], rejected: [], error: message });
      return;
    }
    const applied = next.workspace?.applied ?? [];
    const rejected = (next.workspace?.rejected ?? []).map((r) => `${r.key}: ${r.reason}`);
    const previous = this.current;
    this.current = next;
    const autoAllowed = allowedModes(next.settings, this.options.trusted).includes("auto");
    if (this.active !== undefined && next.commercial?.blocked.includes(this.active.model) === true) {
      // 진행 중 작업의 외부 모델이 막혔다 — 더 보내지 않고 작업을 멈춘다(다음 모델 호출 전에)
      this.active.agent.reportConfigError(`외부(상용) 모델 ${this.active.model} 이 설정에서 막혀 작업을 멈춥니다 — ${next.commercial.access.allowed ? "" : next.commercial.access.message}`);
      this.active.abort.abort();
    }
    if (this.active !== undefined) {
      this.active.agent.updateSettings(next.settings, { applied, rejected });
      if (!this.active.modeFixed && next.settings.policy.defaultMode !== previous.settings.policy.defaultMode) {
        this.active.agent.gate.setMode(next.settings.policy.defaultMode);
      }
      // 자동 모드를 막았으면 고른 모드와 상관없이 진행 중 작업도 승인 모드로
      if (!autoAllowed && this.active.agent.gate.mode === "auto") this.active.agent.gate.setMode("approve");
    }
    // 세션에서 고른 값이 좁혀진 범위 밖이면 버린다(모델이 빠짐, 자동 모드 막힘, 모델이 모르는 추론 강도)
    const rest = { ...this.selection };
    if (rest.model !== undefined && !next.settings.models.some((m) => m.id === rest.model)) delete rest.model;
    if (rest.mode === "auto" && !autoAllowed) delete rest.mode;
    if (rest.reasoning !== undefined) {
      let levels: ReasoningLevel[] = [];
      try {
        levels = reasoningLevels(this.resolve(next.settings, rest.model, next));
      } catch {
        // 고를 모델이 없다(상용 정책이 모두 걸렀다) — 강도도 버린다
      }
      if (!levels.includes(rest.reasoning)) delete rest.reasoning;
    }
    this.selection = rest;
    this.options.onReload?.({ effective: next, applied, rejected });
  }

  /**
   * 세션에서 모드·모델·추론 강도를 고른다. 모드는 진행 중 작업에도 다음 도구 호출부터, 모델·추론 강도는 다음 작업부터.
   * 없는 모델이나 프로필이 모르는 추론 강도는 SettingsError.
   * @returns 진행 중 작업에 바로 반영하지 못하고 다음 작업으로 미룬 항목
   */
  select(change: SessionSelection): Array<"model" | "reasoning"> {
    const settings = this.current.settings;
    // 확장 화면이 막는 것만 믿지 않는다 — 좁혀진 범위·신뢰를 여기서 다시 본다
    if (change.mode !== undefined && !allowedModes(settings, this.options.trusted).includes(change.mode)) {
      const why = this.options.trusted ? "설정(policy.allowAuto)이 자동 모드를 막았습니다" : "신뢰하지 않은 폴더에서는 자동 모드를 고를 수 없습니다";
      throw new SettingsError("모드 선택", [why]);
    }
    const modelId = change.model ?? this.selection.model;
    const model = this.resolve(settings, modelId);
    const levels = reasoningLevels(model);
    // 진행 중 작업을 처음 쓰는 외부 공급자로 바꾸지 않는다 — 확인은 작업을 시작할 때 받는다
    if (this.active !== undefined && change.model !== undefined && model.connection.external && !this.consents.has(this.options.projectRoot, model.connection)) {
      throw new SettingsError("모델 선택", [`${model.connection.id}: 이 프로젝트에서 처음 쓰는 외부 모델은 새 작업을 시작할 때 고르세요(보내기 전 확인을 받습니다)`]);
    }
    if (change.reasoning !== undefined && !levels.includes(change.reasoning)) {
      throw new SettingsError("추론 강도", [`${model.connection.id} 의 프로필이 지원하지 않는 강도: ${String(change.reasoning)} (${levels.join("|")} 중 하나)`]);
    }
    const next: SessionSelection = { ...this.selection, ...change };
    // 모델을 바꿔 전에 고른 추론 강도를 새 프로필이 모르면 버린다(프로필 기본)
    if (change.model !== undefined && change.reasoning === undefined && next.reasoning !== undefined && !levels.includes(next.reasoning)) delete next.reasoning;
    // 진행 중 작업: 모델 연결을 먼저 만든다(비밀값이 없으면 고르기 전에 실패)
    const provider = this.active !== undefined && change.model !== undefined ? createProvider(model, settings, process.env, this.options.providerDeps) : undefined;
    this.selection = next;
    if (this.active !== undefined) {
      if (change.mode !== undefined) {
        this.active.agent.gate.setMode(change.mode);
        this.active.modeFixed = true;
      }
      if (provider !== undefined) {
        this.active.model = model.connection.id;
        this.active.agent.switchModel({
          provider,
          profile: model.profile,
          modelLabel: modelLabel(model),
          meter: meterOf(model),
          ...(next.reasoning === undefined ? {} : { reasoning: next.reasoning }),
        });
      } else if (change.reasoning !== undefined) {
        this.active.agent.setReasoning(change.reasoning);
      }
    }
    // 모드·모델·추론 강도 모두 진행 중 작업에 다음 모델·도구 호출부터 반영된다(미루는 항목 없음 — 규약 호환으로 남긴다)
    return [];
  }

  /** 모델 연결 하나를 만든다(대기 순번 조회 등). 없는 모델·비밀값이 없으면 SettingsError */
  provider(modelId?: string): { model: ResolvedModel; provider: OpenAICompatibleProvider } {
    const model = this.resolve(this.current.settings, modelId ?? this.selection.model);
    return { model, provider: createProvider(model, this.current.settings, process.env, this.options.providerDeps) };
  }

  /** 채팅에서 붙인 맥락을 글로 만든다(UI 2단계). 읽기 규칙은 read_file 과 같다(.agentignore·프로젝트 밖은 빠진다) */
  /**
   * 인라인 편집(UI 채팅 3단계): 모델 한 번으로 고른 줄을 고쳐 쓴다. 도구·작업 루프 없음.
   * 신뢰하지 않은 폴더·.agentignore 대상·프로젝트 밖 파일은 모델에 보내지 않는다. 상용 모델은 작업과 같은 관문(허용·첫 전송 확인·월 한도)을 지나고 장부에 남는다.
   */
  async inlineEdit(req: InlineEditRequest, signal?: AbortSignal): Promise<{ replacement: string; model: string; promptTokens?: number; completionTokens?: number }> {
    if (!this.options.trusted) throw new SettingsError("인라인 편집", ["신뢰하지 않은 폴더는 읽기 전용입니다"]);
    if (this.active !== undefined) throw new SettingsError("인라인 편집", ["작업이 진행 중입니다 — 끝난 뒤 다시 하세요"]);
    const settings = this.current.settings;
    const fs = new ProjectFs(this.options.projectRoot, { files: settings.files });
    fs.resolve(req.path, "read");
    if (req.selected.length > INLINE_EDIT_MAX_CHARS) throw new SettingsError("인라인 편집", [`고른 줄이 너무 깁니다(${req.selected.length}자, 최대 ${INLINE_EDIT_MAX_CHARS}자)`]);
    const model = this.resolve(settings, this.selection.model);
    await this.ensureExternal(model, signal);
    const meter = meterOf(model);
    const blocked = this.ledger.check(meter, settings.commercial.monthlyLimit);
    if (blocked !== undefined) throw new SettingsError("모델 선택", [blocked]);
    const provider = createProvider(model, settings, process.env, this.options.providerDeps);
    const reasoning = this.selection.reasoning;
    const response = await provider.chat(
      { messages: inlineEditMessages(req), ...(reasoning === undefined || model.profile.reasoning.levels[reasoning] === undefined ? {} : { reasoning }) },
      signal === undefined ? {} : { signal },
    );
    const usage = response.usage;
    const cost = callCost(usage, meter.cost);
    this.ledger.record({
      at: new Date().toISOString(),
      project: projectId(this.options.projectRoot),
      taskId: "inline-edit",
      model: meter.id,
      external: meter.external,
      promptTokens: usage?.promptTokens ?? 0,
      completionTokens: usage?.completionTokens ?? 0,
      ...(usage?.cachedPromptTokens === undefined ? {} : { cachedPromptTokens: usage.cachedPromptTokens }),
      ...(cost === undefined || meter.cost === undefined ? {} : { cost, currency: meter.cost.currency }),
    });
    return {
      replacement: extractReplacement(response.content, req.selected),
      model: model.connection.id,
      ...(usage === undefined ? {} : { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens }),
    };
  }

  /**
   * 연결 확인(UI 설정 2단계): 짧은 질문 하나로 모델 서버가 답하는지 본다. 코드는 보내지 않는다.
   * 외부 모델은 작업과 같은 관문(허용·첫 전송 확인·월 한도)을 지나고 장부에 남는다.
   */
  async checkModel(id: string, signal?: AbortSignal): Promise<{ ok: boolean; model: string; ms: number; reply?: string; error?: string }> {
    const settings = this.current.settings;
    const started = Date.now();
    let model: ResolvedModel;
    try {
      model = this.resolve(settings, id);
      await this.ensureExternal(model, signal);
    } catch (error) {
      return { ok: false, model: id, ms: 0, error: error instanceof SettingsError ? error.issues.join("; ") : error instanceof Error ? error.message : String(error) };
    }
    const meter = meterOf(model);
    try {
      const provider = createProvider(model, settings, process.env, this.options.providerDeps);
      const response = await provider.chat(
        { messages: [{ role: "system", content: "연결 확인이다. 한 단어로만 답한다." }, { role: "user", content: "'ok' 라고만 답하세요." }] },
        signal === undefined ? {} : { signal },
      );
      const usage = response.usage;
      const cost = callCost(usage, meter.cost);
      this.ledger.record({
        at: new Date().toISOString(),
        project: projectId(this.options.projectRoot),
        taskId: "model-check",
        model: meter.id,
        external: meter.external,
        promptTokens: usage?.promptTokens ?? 0,
        completionTokens: usage?.completionTokens ?? 0,
        ...(cost === undefined || meter.cost === undefined ? {} : { cost, currency: meter.cost.currency }),
      });
      const reply = (response.content.trim() === "" ? response.reasoning.trim() : response.content.trim()).slice(0, 80);
      return { ok: true, model: model.connection.id, ms: Date.now() - started, reply };
    } catch (error) {
      return { ok: false, model: model.connection.id, ms: Date.now() - started, error: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * 설정 화면의 규칙·연결 탭(UI 설정 3단계): AGENTS.md 계층(루트·서브 프로젝트)과 크기, 넥사크로 색인 상태.
   * 크기 상한은 기본 모델 프로필의 파일 상한·작업 전체 상한(PRD 7.5).
   */
  projectStatus(): ProjectStatus {
    const settings = this.current.settings;
    const fs = new ProjectFs(this.options.projectRoot, { files: settings.files });
    const subs = detectSubprojects(fs, settings).subprojects;
    const dirs = [{ dir: "", languages: subs.find((x) => x.path === "")?.languages ?? [] }, ...subs.filter((x) => x.path !== "").map((x) => ({ dir: x.path, languages: x.languages }))];
    const files = dirs.map((d) => {
      const read = readAgentsMdAt(fs, d.dir);
      const file = d.dir === "" ? "AGENTS.md" : `${d.dir}/AGENTS.md`;
      return { dir: d.dir, file, languages: d.languages, exists: read.kind === "ok", ignored: read.kind === "ignored", chars: read.kind === "ok" ? read.text.length : 0 };
    });
    let fileLimit = AGENTS_MD_FILE_CHARS;
    try {
      fileLimit = resolveModel(settings).profile.agentsMdFileChars ?? AGENTS_MD_FILE_CHARS;
    } catch {
      // 모델을 못 고르면 기본 상한
    }
    const index = loadNexacroIndex(this.dirs.dataDir);
    const nexacro = subs.some((x) => x.languages.includes("nexacro"));
    return {
      agentsMd: { files, fileLimit, totalLimit: AGENTS_MD_TOTAL_CHARS, total: files.reduce((a, f) => a + f.chars, 0) },
      nexacro: { project: nexacro, indexed: index !== undefined, ...(index === undefined ? {} : { createdAt: index.createdAt, files: index.files.length, roots: index.roots.map((r) => r.root) }) },
    };
  }

  /** MCP 연결 시험(UI 설정 3단계): 켠 서버를 띄워 도구 목록을 받는다(작업과 같은 서버 관리자 — 띄운 서버는 다음 작업이 쓴다) */
  async mcpTest(): Promise<Array<{ id: string; disabled: boolean; tools: string[]; notices: string[] }>> {
    const settings = this.current.settings;
    const disabled = new Set(settings.mcp.disabled);
    const result = settings.mcp.servers.some((x) => !disabled.has(x.id)) ? await this.hub().tools(settings) : { tools: [], notices: [] as string[] };
    return settings.mcp.servers.map((server) => {
      const prefix = mcpToolName(server.id, "");
      return {
        id: server.id,
        disabled: disabled.has(server.id),
        tools: result.tools.filter((t) => t.name.startsWith(prefix)).map((t) => t.name.slice(prefix.length)),
        notices: result.notices.filter((n) => n.includes(`MCP 서버 ${server.id}`)),
      };
    });
  }

  async attachments(items: readonly Attachment[]): Promise<RenderedAttachments> {
    const settings = this.current.settings;
    const fs = new ProjectFs(this.options.projectRoot, { files: settings.files });
    const needsVcs = items.some((i) => i.kind === "diff");
    const vcs = needsVcs ? openVcs(fs, settings).adapter : undefined;
    return renderAttachments(items, { fs, ...(vcs === undefined ? {} : { vcs }), limits: { maxLines: settings.files.maxReadLines, maxChars: DEFAULT_ATTACHMENT_CHARS } });
  }

  /** 모델 연결을 만들고 Agent 를 준비한다. 설정·모델 연결 오류는 SettingsError·ModelError 로 던진다 */
  prepare(request: TaskRequest, onEvent?: (event: TaskEvent) => void): PreparedTask {
    if (this.closed) throw new Error("세션이 닫혔습니다");
    const settings = this.current.settings;
    const model = this.resolve(settings, request.model ?? this.selection.model);
    const provider = createProvider(model, settings, process.env, this.options.providerDeps);
    const mode = request.mode ?? this.selection.mode ?? settings.policy.defaultMode;
    if (mode === "auto" && !settings.policy.allowAuto) throw new SettingsError("모드 선택", ["설정(policy.allowAuto)이 자동 모드를 막았습니다"]);
    const reasoning = request.reasoning ?? this.selection.reasoning;
    const emit = onEvent ?? this.options.onEvent;
    const routed = this.routePlanner(settings, model, request.plan ?? true);
    const agent = new Agent({
      projectRoot: this.options.projectRoot,
      settings,
      provider,
      profile: model.profile,
      modelLabel: modelLabel(model),
      meter: meterOf(model),
      usage: this.usageGuard(),
      ...(routed.planner === undefined ? {} : { planner: routed.planner.live }),
      mode,
      approver: this.options.approver,
      readOnly: !this.options.trusted,
      dirs: this.dirs,
      ...(emit === undefined ? {} : { onEvent: emit }),
      ...(request.verify === undefined ? {} : { verify: request.verify }),
      ...(request.plan === undefined ? {} : { plan: request.plan }),
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(request.maxSteps === undefined ? {} : { maxSteps: request.maxSteps }),
      ...(this.options.gitExe === undefined ? {} : { gitExe: this.options.gitExe }),
      ...(this.options.commandParser === undefined ? {} : { commandParser: this.options.commandParser }),
      ...(this.options.beforeWrite === undefined ? {} : { beforeWrite: this.options.beforeWrite }),
      ...(this.options.onModelFailure === undefined ? {} : { onModelFailure: this.options.onModelFailure }),
      ...(this.options.lsp === undefined ? {} : { lsp: this.options.lsp }),
      // 등록 도구·MCP 서버의 토큰은 모델 연결과 같은 보관소에서(확장: SecretStorage, CLI: DPAPI)
      readSecret: this.readSecret,
      mcp: this.hub(),
    });
    const modeFixed = request.mode !== undefined || this.selection.mode !== undefined;
    if (routed.notice !== undefined) {
      // 계획 모델을 못 쓴다: 작업 모델로 계획한다(만들 때 Agent 에 넣지 않았으므로 알림만 남긴다)
      agent.dropPlanner(routed.notice);
    }
    return { taskId: newTaskId(), goal: request.goal, agent, model, mode, modeFixed, ...(routed.planner === undefined ? {} : { planner: routed.planner.model }) };
  }

  /** 준비한 작업을 돌린다. 한 세션에 작업은 하나씩 */
  async run(task: PreparedTask, signal?: AbortSignal): Promise<TaskResult> {
    if (this.active !== undefined) throw new Error("이미 진행 중인 작업이 있습니다");
    // 외부(상용) 모델이면 지금 설정으로 다시 허용을 보고, 이 프로젝트·공급자에서 처음이면 확인을 받는다(5단계 M32)
    await this.ensureExternal(task.model, signal);
    // 계획 모델(M36)도 같은 관문을 지난다. 막히면 작업을 실패시키지 않고 작업 모델로 계획한다
    if (task.planner !== undefined) {
      try {
        await this.ensureExternal(task.planner, signal);
      } catch (error) {
        const reason = error instanceof SettingsError ? error.issues.join("; ") : error instanceof Error ? error.message : String(error);
        task.agent.dropPlanner(`계획 모델 ${task.planner.connection.id} 를 쓰지 않고 ${task.model.connection.id} 로 계획합니다 — ${reason}`);
      }
    }
    // 작업 중 설정이 상용 모델을 막으면(reload) 세션이 작업을 멈출 수 있게 신호를 하나 더 둔다
    const abort = new AbortController();
    const onAbort = (): void => abort.abort();
    if (signal?.aborted === true) abort.abort();
    signal?.addEventListener("abort", onAbort, { once: true });
    this.active = { agent: task.agent, modeFixed: task.modeFixed, model: task.model.connection.id, abort };
    try {
      return await task.agent.run(task.goal, abort.signal, task.taskId);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.active = undefined;
    }
  }

  /**
   * 규칙 후보(4단계 M30): 작업이 끝난 뒤 그 작업의 지시문(사용자가 입력한 글)만으로 만든다.
   * 신뢰하지 않은 폴더·거르기 표현이 없는 지시문은 모델을 부르지 않는다. 같은 모델 연결을 쓴다.
   */
  async proposeRules(task: Pick<PreparedTask, "goal" | "model">, signal?: AbortSignal): Promise<ProposeRulesResult> {
    const settings = this.current.settings;
    if (!this.options.trusted || settings.agentsMd.ruleTriggers.length === 0) return { candidates: [], sentences: [], modelCalls: 0 };
    const fs = new ProjectFs(this.options.projectRoot, { files: settings.files });
    const provider = createProvider(task.model, settings, process.env, this.options.providerDeps);
    return proposeRules({
      instruction: task.goal,
      triggers: settings.agentsMd.ruleTriggers,
      targets: ruleTargets(fs, settings),
      fileLimit: task.model.profile.agentsMdFileChars ?? AGENTS_MD_FILE_CHARS,
      provider,
      // 추론 low(측정: off 는 처음 보는 일반 지시의 오탐 9/15, low 는 0/15 — 4단계 계획 M30 기록). 없으면 프로필 기본
      ...(task.model.profile.reasoning.levels.low === undefined ? {} : { reasoning: "low" as const }),
      ...(signal === undefined ? {} : { signal }),
    });
  }

  /** 규칙 후보 하나를 반영한다. auto 는 사용자 범위 autoApplyAdditions 가 켜졌을 때만 받아들인다 */
  async applyRule(candidate: RuleCandidate, options: { toRoot?: boolean; auto?: boolean; signal?: AbortSignal } = {}): Promise<ApplyRuleResult> {
    if (!this.options.trusted) return { status: "failed", file: candidate.file, message: "신뢰하지 않은 폴더는 읽기 전용입니다" };
    const settings = this.current.settings;
    const auto = options.auto === true && settings.agentsMd.autoApplyAdditions;
    return applyRuleCandidate(
      { projectRoot: this.options.projectRoot, settings, dirs: this.dirs, approver: this.options.approver, ...(this.options.gitExe === undefined ? {} : { gitExe: this.options.gitExe }) },
      candidate,
      { ...options, auto },
    );
  }

  private get readSecret(): (name: string) => string | undefined {
    return this.options.providerDeps?.readSecret ?? new SecretStore(secretsDir(this.dirs)).reader();
  }

  /** MCP 서버 관리자(세션에 하나) */
  hub(): McpHub {
    this.mcpHub ??= new McpHub({ projectRoot: this.options.projectRoot, dataDir: this.dirs.dataDir, readSecret: (name) => this.readSecret(name) });
    return this.mcpHub;
  }

  close(): void {
    this.closed = true;
    this.watcher?.close();
    // 서버 입력을 닫고(곧 끝난다) 끝나지 않으면 트리째 끝낸다. 코어가 먼저 끝나도 Job Object 가 함께 끝낸다
    void this.mcpHub?.close();
    this.mcpHub = undefined;
  }
}
