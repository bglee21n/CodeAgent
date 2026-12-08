/**
 * 프로젝트 세션(3단계 계획 M17): 설정 층 읽기 → 모델 연결 → Agent 만들기 → 설정 감시를 한 곳에서 조립한다.
 * CLI(`codeagent run`)와 확장용 코어 서버가 같은 조립을 쓴다. 신뢰 여부·비밀값 읽기·승인자는 부르는 쪽이 넘긴다
 * (CLI 는 신뢰 목록·DPAPI·터미널, 서버는 Workspace Trust·SecretStorage·승인 화면).
 */
import { Agent, type TaskResult } from "../agent/agent.js";
import type { TaskEvent } from "../agent/events.js";
import { newTaskId } from "../agent/log.js";
import { loadLayers, workspaceSettingsFile, type EffectiveSettings } from "../config/layers.js";
import { SettingsError, resolveModel, type ResolvedModel } from "../config/load.js";
import { REASONING_LEVELS, type ReasoningLevel } from "../config/schema.js";
import { SettingsWatcher } from "../config/watch.js";
import { createProvider, type OpenAICompatibleProvider, type ProviderDeps } from "../model/openai.js";
import { agentDirs, settingsFile, type AgentDirs } from "../paths.js";
import type { Approver } from "../policy/gate.js";
import type { Mode } from "../policy/table.js";
import type { CommandParser } from "../shell/ps-parser.js";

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
}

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
}

/** 세션에서 고른 값(상태바 전환, 3단계 M21). 설정 파일은 고치지 않는다 */
export interface SessionSelection {
  mode?: Mode;
  model?: string;
  reasoning?: ReasoningLevel;
}

export class ProjectSession {
  private current: EffectiveSettings;
  private readonly watcher: SettingsWatcher | undefined;
  private readonly userFile: string;
  private readonly dirs: AgentDirs;
  private selection: SessionSelection = {};
  private active: { agent: Agent; modeFixed: boolean } | undefined;
  private closed = false;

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
    if (this.active !== undefined) {
      this.active.agent.updateSettings(next.settings, { applied, rejected });
      if (!this.active.modeFixed && next.settings.policy.defaultMode !== previous.settings.policy.defaultMode) {
        this.active.agent.gate.setMode(next.settings.policy.defaultMode);
      }
    }
    // 세션에서 고른 모델이 설정에서 빠졌으면 고른 값을 버린다
    if (this.selection.model !== undefined && !next.settings.models.some((m) => m.id === this.selection.model)) {
      const rest = { ...this.selection };
      delete rest.model;
      this.selection = rest;
    }
    this.options.onReload?.({ effective: next, applied, rejected });
  }

  /**
   * 세션에서 모드·모델·추론 강도를 고른다. 모드는 진행 중 작업에도 다음 도구 호출부터, 모델·추론 강도는 다음 작업부터.
   * 없는 모델이나 프로필이 모르는 추론 강도는 SettingsError.
   * @returns 진행 중 작업에 바로 반영하지 못하고 다음 작업으로 미룬 항목
   */
  select(change: SessionSelection): Array<"model" | "reasoning"> {
    if (change.model !== undefined) resolveModel(this.current.settings, change.model);
    if (change.reasoning !== undefined && !REASONING_LEVELS.includes(change.reasoning)) {
      throw new SettingsError("추론 강도", [`${String(change.reasoning)}: ${REASONING_LEVELS.join("|")} 중 하나`]);
    }
    this.selection = { ...this.selection, ...change };
    const deferred: Array<"model" | "reasoning"> = [];
    if (this.active !== undefined) {
      if (change.mode !== undefined) {
        this.active.agent.gate.setMode(change.mode);
        this.active.modeFixed = true;
      }
      if (change.model !== undefined) deferred.push("model");
      if (change.reasoning !== undefined) deferred.push("reasoning");
    }
    return deferred;
  }

  /** 모델 연결 하나를 만든다(대기 순번 조회 등). 없는 모델·비밀값이 없으면 SettingsError */
  provider(modelId?: string): { model: ResolvedModel; provider: OpenAICompatibleProvider } {
    const model = resolveModel(this.current.settings, modelId ?? this.selection.model);
    return { model, provider: createProvider(model, this.current.settings, process.env, this.options.providerDeps) };
  }

  /** 모델 연결을 만들고 Agent 를 준비한다. 설정·모델 연결 오류는 SettingsError·ModelError 로 던진다 */
  prepare(request: TaskRequest, onEvent?: (event: TaskEvent) => void): PreparedTask {
    if (this.closed) throw new Error("세션이 닫혔습니다");
    const settings = this.current.settings;
    const model = resolveModel(settings, request.model ?? this.selection.model);
    const provider = createProvider(model, settings, process.env, this.options.providerDeps);
    const mode = request.mode ?? this.selection.mode ?? settings.policy.defaultMode;
    const reasoning = request.reasoning ?? this.selection.reasoning;
    const emit = onEvent ?? this.options.onEvent;
    const agent = new Agent({
      projectRoot: this.options.projectRoot,
      settings,
      provider,
      profile: model.profile,
      modelLabel: `${model.connection.id} (${model.connection.model})`,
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
    });
    const modeFixed = request.mode !== undefined || this.selection.mode !== undefined;
    return { taskId: newTaskId(), goal: request.goal, agent, model, mode, modeFixed };
  }

  /** 준비한 작업을 돌린다. 한 세션에 작업은 하나씩 */
  async run(task: PreparedTask, signal?: AbortSignal): Promise<TaskResult> {
    if (this.active !== undefined) throw new Error("이미 진행 중인 작업이 있습니다");
    this.active = { agent: task.agent, modeFixed: task.modeFixed };
    try {
      return await task.agent.run(task.goal, signal, task.taskId);
    } finally {
      this.active = undefined;
    }
  }

  close(): void {
    this.closed = true;
    this.watcher?.close();
  }
}
