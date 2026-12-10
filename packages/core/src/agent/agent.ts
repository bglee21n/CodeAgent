import path from "node:path";
import { containsRedactionMark } from "../model/redact.js";
import { addCall, callCost, emptyTotals, type UsageTotals } from "../model/cost.js";
import type { ModelMeter, UsageEntry } from "../usage/ledger.js";
import type { Usage } from "../model/types.js";
import { findBundledGit } from "../checkpoint/git.js";
import { CheckpointStore, needsCheckpoint } from "../checkpoint/store.js";
import { AGENTS_MD_FILE_CHARS, AGENTS_MD_TOTAL_CHARS, type ModelProfile, type ReasoningLevel, type Settings } from "../config/schema.js";
import { ProjectFs } from "../fs/project-fs.js";
import { ModelError } from "../model/errors.js";
import { callWithTools, toToolDefinition } from "../model/tools.js";
import type { ChatMessage, ModelEvent, ModelProvider } from "../model/types.js";
import { agentDirs, projectDirs, type AgentDirs } from "../paths.js";
import { PolicyGate, type Approver } from "../policy/gate.js";
import type { Classification } from "../policy/grades.js";
import { ProtectedFiles } from "../policy/protected.js";
import type { Mode } from "../policy/table.js";
import {
  prepareAgentsMd,
  protectedPathsFrom,
  readAgentsMdAt,
  subprojectRulesMessage,
  summaryPrompt,
  type Summarizer,
} from "../project/agents-md.js";
import { detectSubprojects, displayPath, markerMatcher, ownerOf, ownersOf, type Subproject } from "../project/subprojects.js";
import type { CommandParser } from "../shell/ps-parser.js";
import { FILE_TOOLS } from "../tools/file-tools.js";
import { McpHub } from "../mcp/hub.js";
import { registeredSecretNames, registeredTools } from "../tools/registry.js";
import { NEXACRO_LINT, isXfdl, runNexacroCheck } from "../nexacro/check.js";
import { loadNexacroCatalog, loadNexacroIndex } from "../nexacro/index-store.js";
import { patternsDir } from "../nexacro/patterns.js";
import { nexacroLintToolWith, nexacroPatternTool, nexacroReference, searchNexacroDocsTool, wantsNexacroReference } from "../tools/nexacro-tools.js";
import { afterEditNote, diagnosticsBefore, lspTools, type EditorLsp, type LspDiagnostic } from "../tools/lsp-tools.js";
import { runCommandTool } from "../tools/shell-tool.js";
import { fail, type AgentTool, type ToolContext, type ToolResult } from "../tools/types.js";
import { VCS_TOOLS } from "../tools/vcs-tools.js";
import { openVcs } from "../vcs/open.js";
import type { VcsAdapter } from "../vcs/types.js";
import { compactMessages, estimateTokens } from "./context.js";
import type { TaskEvent, TaskStatus } from "./events.js";
import { newTaskId, TaskLog } from "./log.js";
import { ACT_INSTRUCTION, asksToProceed, PLAN_INSTRUCTION, PROCEED_NUDGE, projectContext, SYSTEM_PROMPT } from "./prompt.js";

/** 가림 표시가 든 도구 호출에 돌려주는 말(5단계 M33) */
export const REDACTED_ARGUMENT =
  "인자에 [가림:…] 표시가 있습니다. 외부 모델로 보낼 때 비밀값을 가린 자리라 실제 값이 아닙니다 — 그 값을 쓰거나 고치는 일은 하지 말고, 사람이 직접 넣어야 한다고 답에 적으세요. 가린 줄을 건드리지 않는 범위로 수정하세요.";

/**
 * 에이전트 루프(1단계 계획 M7): 목표 → 계획 → 도구 실행 → 결과 확인 → 반복 → 완료 판단.
 * 수정이 있으면 끝내기 전에 언어 프로필의 검증 명령을 돌리고, 실패하면 로그를 붙여 다시 시킨다.
 */
/** 작업 중 바꿀 수 있는 모델 연결(3단계 M21) */

export interface LiveModel {
  provider: ModelProvider;
  profile: ModelProfile;
  /** 화면·로그용 모델 이름 */
  modelLabel: string;
  reasoning?: ReasoningLevel;
  /** 호출량·비용 계량(5단계 M35): 연결 id·외부 여부·단가 */
  meter?: ModelMeter;
}

/** 호출량 기록·월 한도(5단계 M35). 없으면 작업 합계만 낸다 */
export interface UsageGuard {
  /** 이 모델로 한 번 더 불러도 되는지. 막으면 문장 */
  check(meter: ModelMeter | undefined): string | undefined;
  record(entry: UsageEntry): void;
}

/** 파일 도구가 쓰기 직전 화면에 묻는 결과(3단계 M23): 저장하지 않은 편집기 변경이 있으면 보류하고 묻는다 */
export type BeforeWrite = (request: { taskId: string; paths: string[] }, signal?: AbortSignal) => Promise<{ proceed: true } | { proceed: false; reason: string }>;

/** 모델 서버 장애로 일시 정지했을 때 묻는다(PRD 7.7). true 면 같은 대화로 다시 부른다, false 면 작업을 끝낸다 */
export type ModelFailureHandler = (failure: ModelFailure, signal?: AbortSignal) => Promise<boolean>;

export interface ModelFailure {
  taskId: string;
  code: string;
  message: string;
  /** 이 호출에서 몇 번째 일시 정지인지(1부터) */
  pause: number;
}

/** 일시 정지할 오류: 서버·연결 쪽. 응답 형식·설정 오류는 다시 불러도 같으니 끝낸다 */
const PAUSABLE: ReadonlySet<string> = new Set(["network", "timeout", "stream_interrupted", "http"]);

export interface AgentOptions {
  projectRoot: string;
  settings: Settings;
  provider: ModelProvider;
  profile: ModelProfile;
  /** 화면·로그용 모델 이름 */
  modelLabel: string;
  meter?: ModelMeter;
  usage?: UsageGuard;
  /** 계획 호출만 이 모델로(5단계 M36 routing.plan). 실행 단계는 provider 그대로 */
  planner?: LiveModel;
  mode: Mode;
  approver: Approver;
  /** 신뢰하지 않은 폴더: read 가 아닌 도구 호출을 모두 거부한다(PRD 7.6) */
  readOnly?: boolean;
  reasoning?: ReasoningLevel;
  dirs?: AgentDirs;
  /** 체크포인트용 git(기본: 동봉 MinGit) */
  gitExe?: string;
  commandParser?: CommandParser;
  /** 수정 뒤 검증 명령 실행(기본 true) */
  verify?: boolean;
  /** 검증 실패 뒤 다시 시킬 횟수(기본: 모델 프로필의 verifyRetries) */
  verifyRetries?: number;
  /** 계획 단계(기본 true) */
  plan?: boolean;
  /** 프로필의 maxSteps 대신 */
  maxSteps?: number;
  /** 로그에서 가릴 값(API 키 등) */
  secrets?: readonly string[];
  onEvent?: (event: TaskEvent) => void;
  /** 파일 도구가 쓰기 직전(체크포인트 전)에 부른다. 없으면(CLI) 묻지 않는다 */
  beforeWrite?: BeforeWrite;
  /** 등록 도구(http)의 토큰 읽기(4단계 M25). 읽은 값은 작업 로그에서 가린다 */
  readSecret?: (name: string) => string | undefined;
  /** 등록 도구(http)의 fetch(시험용) */
  toolFetch?: typeof fetch;
  /** MCP 서버 관리자(세션이 가진다, 4단계 M26). 없으면 설정에 서버가 있을 때 이 작업 동안만 띄운다 */
  mcp?: McpHub;
  /** 편집기 언어 기능(확장, 4단계 M27). 없으면(CLI·평가) LSP 도구·편집 뒤 진단이 없다 */
  lsp?: EditorLsp;
  /**
   * 모델 서버 장애(재시도까지 실패)에서 일시 정지하고 묻는다(PRD 7.7). 없으면(평가·비대화형 CLI) 작업을 failed 로 끝낸다.
   * 정지 동안 대화·체크포인트·도구 문맥은 그대로다 — 다시 시도하면 같은 호출부터 이어 간다.
   */
  onModelFailure?: ModelFailureHandler;
}

export interface TaskResult {
  taskId: string;
  status: TaskStatus;
  summary: string;
  steps: number;
  startCheckpoint?: string;
  lastCheckpoint?: string;
  changedFiles: string[];
  logFile: string;
  /** 이 작업의 호출량·비용(5단계 M35) */
  usage?: UsageTotals;
}

const RESPONSE_RESERVE_TOKENS = 4096;
const VERIFY_LOG_CHARS = 4000;
const TOOL_EVENT_CHARS = 2000;

const UNVERIFIED_NOTE = "(자동 검증 없음: 이 폴더에는 검증 명령(빌드·테스트)이 없어 바꾼 파일을 실행해 보지 않았습니다. 직접 실행해 확인하세요.)";

/** 같은 호출(같은 도구·같은 입력)이 파일이 바뀌지 않은 채 이만큼 실패하면 경고하고, 다시 오면 실행하지 않는다 */
const REPEAT_BLOCK = 2;
/** 실행하지 않은 것까지 이만큼 되풀이하면 작업을 끝낸다(단계를 다 쓰기 전에) */
const REPEAT_GIVE_UP = 5;
const REPEAT_WARNING = (n: number): string =>
  `(같은 호출이 같은 입력으로 ${n}번째 실패했다. 같은 입력으로 다시 부르면 실행하지 않는다 — 오류 메시지를 읽고 다른 방법을 써라: 파일을 다시 읽어 지금 내용으로 old_text 를 만들거나, 명령이 알려 준 오류 줄을 고치거나, 다른 접근을 택하라.)`;
const REPEAT_BLOCKED = (tool: string, n: number): string =>
  `이 호출은 실행하지 않았다: ${tool} 가 같은 입력으로 이미 ${n}번 실패했고 그 뒤 파일도 바뀌지 않았다. 같은 호출은 같은 결과를 낸다. 앞의 오류를 보고 입력을 바꾸거나 다른 방법을 택하라. 더 할 수 없으면 도구 없이 지금까지 한 일과 막힌 이유를 답하라.`;

class Cancelled extends Error {}
/** 월 한도(M35)에 닿아 멈춘다 */
class UsageLimitReached extends Error {}

export class Agent {
  readonly gate: PolicyGate;
  /** 실행 중인 작업의 도구 문맥(설정이 바뀌면 여기의 settings 를 바꾼다) */
  private liveCtx: ToolContext | undefined;
  /** 지금 쓰는 모델(작업 중 상태바에서 바꿀 수 있다 — 다음 모델 호출부터) */
  private live: LiveModel;
  private liveLog: TaskLog | undefined;
  private readonly emitPolicy: { target: ((e: TaskEvent) => void) | undefined } = { target: undefined };
  /** AGENTS.md "수정 금지" 절의 경로(M12). 설정의 보호 파일에 더한다 */
  private extraProtected: string[] = [];
  /** 계획 모델(M36). 세션이 시작 전에 빼면(허용·확인·한도) 작업 모델로 계획한다 */
  private planner: LiveModel | undefined;
  /** 작업 시작 때 알릴 문장(계획 모델을 뺀 이유 등) */
  private readonly startNotices: string[] = [];
  /** 이 작업만을 위해 띄운 MCP 서버 관리자(세션 것이 없을 때) */
  private ownHub: McpHub | undefined;

  constructor(private readonly options: AgentOptions) {
    this.live = {
      provider: options.provider,
      profile: options.profile,
      modelLabel: options.modelLabel,
      ...(options.meter === undefined ? {} : { meter: options.meter }),
      ...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
    };
    this.planner = options.planner;
    this.gate = new PolicyGate({
      mode: options.mode,
      protectedFiles: ProtectedFiles.fromSettings(options.settings),
      approver: options.approver,
      readOnly: options.readOnly ?? false,
      onEvent: (event) => this.emitPolicy.target?.({ type: "policy", event }),
    });
  }

  /**
   * 설정이 바뀌었을 때(PRD 7.6): 보호 파일·셸·파일 도구 상한은 다음 도구 호출부터, 승인 대기 중인 호출은
   * 새 정책으로 다시 판정한다. 프로젝트 파일 목록(.agentignore·검색 제외)과 언어 프로필은 다음 작업부터.
   */
  updateSettings(settings: Settings, change: { applied?: string[]; rejected?: string[] } = {}): void {
    if (this.liveCtx !== undefined) this.liveCtx.settings = settings;
    this.emitPolicy.target?.({ type: "config_changed", applied: change.applied ?? [], rejected: change.rejected ?? [] });
    this.gate.setProtectedFiles(this.protectedFor(settings));
  }

  /** 지금 쓰는 모델 이름(화면용) */
  get modelLabel(): string {
    return this.live.modelLabel;
  }

  /**
   * 모델을 바꾼다(3단계 M21). 진행 중 작업이면 다음 모델 호출부터 새 모델을 쓴다. 대화 기록·단계 상한은 그대로다.
   * reasoning 을 주지 않으면 새 모델 프로필의 기본 강도를 쓴다.
   */
  switchModel(next: LiveModel): void {
    this.live = { ...next };
    this.liveLog?.addSecrets(next.provider.secrets ?? []);
    this.emitPolicy.target?.({ type: "model_changed", model: next.modelLabel, ...(next.reasoning === undefined ? {} : { reasoning: next.reasoning }) });
  }

  /** 계획 모델 이름(M36). 없으면 작업 모델로 계획한다 */
  get plannerLabel(): string | undefined {
    return this.planner?.modelLabel;
  }

  /** 계획 모델을 빼고 작업 모델로 계획한다(M36) — 이유는 작업 시작 때 notice 로 알린다 */
  dropPlanner(reason: string): void {
    this.planner = undefined;
    this.startNotices.push(reason);
  }

  /** 추론 강도를 바꾼다(다음 모델 호출부터). undefined 면 프로필 기본 */
  setReasoning(reasoning: ReasoningLevel | undefined): void {
    const rest: LiveModel = {
      provider: this.live.provider,
      profile: this.live.profile,
      modelLabel: this.live.modelLabel,
      ...(this.live.meter === undefined ? {} : { meter: this.live.meter }),
    };
    this.live = reasoning === undefined ? rest : { ...rest, reasoning };
    this.emitPolicy.target?.({ type: "model_changed", model: this.live.modelLabel, ...(reasoning === undefined ? {} : { reasoning }) });
  }

  private protectedFor(settings: Settings): ProtectedFiles {
    return new ProtectedFiles([...ProtectedFiles.fromSettings(settings).patterns, ...this.extraProtected]);
  }

  /** 설정 파일을 다시 읽지 못했을 때 알린다(이전 설정을 그대로 쓴다) */
  reportConfigError(error: string): void {
    this.emitPolicy.target?.({ type: "config_changed", applied: [], rejected: [], error });
  }

  /** taskId: 화면이 작업을 미리 알아야 할 때(서버 모드) 정해서 넘긴다. 기본은 새로 만든다 */
  async run(goal: string, signal?: AbortSignal, taskId: string = newTaskId()): Promise<TaskResult> {
    const o = this.options;
    const settings = o.settings;
    const fs = new ProjectFs(o.projectRoot, { files: settings.files });
    const project = projectDirs(o.dirs ?? agentDirs(), fs.root);
    // 등록 도구(http)의 토큰도 로그에서 가린다(값은 작업 시작 때 한 번 읽어 둔다)
    const toolSecrets = new Map<string, string>();
    for (const name of registeredSecretNames(settings)) {
      let value: string | undefined;
      try {
        value = o.readSecret?.(name);
      } catch {
        value = undefined;
      }
      if (value !== undefined && value !== "") toolSecrets.set(name, value);
    }
    const log = new TaskLog(project.logs, taskId, [...(o.secrets ?? []), ...(this.live.provider.secrets ?? []), ...(this.planner?.provider.secrets ?? []), ...toolSecrets.values()]);
    this.liveLog = log;
    const emit = (event: TaskEvent): void => {
      if (event.type !== "model_delta" && event.type !== "tool_output") log.write({ event });
      o.onEvent?.(event);
    };
    this.emitPolicy.target = emit;

    // 형상 관리·언어·규칙
    const opened = openVcs(fs, settings);
    if (opened.message !== undefined) emit({ type: "notice", message: opened.message });
    const vcs: VcsAdapter | undefined = opened.adapter;
    if (vcs !== undefined) {
      try {
        fs.addSearchExclude(await vcs.ignored());
      } catch (error) {
        emit({ type: "notice", message: `형상 관리의 무시 목록을 읽지 못했습니다: ${(error as Error).message}` });
      }
    }
    const detected = detectSubprojects(fs, settings);
    let subprojects: Subproject[] = detected.subprojects;
    const isMarker = markerMatcher(settings);

    // AGENTS.md(M12): "수정 금지" 절의 경로는 싣기 전에도 모든 서브 프로젝트에서 모아 보호 파일에 더한다
    const collectProtected = (): void => {
      const extra: string[] = [];
      for (const dir of new Set(["", ...subprojects.filter((sp) => sp.agentsMd).map((sp) => sp.path)])) {
        const read = readAgentsMdAt(fs, dir);
        if (read.kind === "ok") extra.push(...protectedPathsFrom(read.text, dir));
      }
      this.extraProtected = [...new Set(extra)];
      this.gate.setProtectedFiles(this.protectedFor(this.liveCtx?.settings ?? settings));
    };
    collectProtected();
    const rulesCacheDir = path.join(project.root, "agents-md");
    const fileChars = o.profile.agentsMdFileChars ?? AGENTS_MD_FILE_CHARS;
    const totalChars = o.profile.agentsMdTotalChars ?? AGENTS_MD_TOTAL_CHARS;
    let rulesChars = 0;
    /** 실은(또는 싣지 않기로 한) AGENTS.md 의 폴더 */
    const rulesSeen = new Set<string>();
    /** 다음 사용자 메시지로 덧붙일 서브 프로젝트 규칙 */
    let pendingRules: { file: string; text: string }[] = [];
    /** 압축에서 지우지 않을 규칙 메시지 */
    const ruleMessages = new WeakSet<ChatMessage>();

    // 체크포인트
    let checkpoints: CheckpointStore | undefined;
    if (settings.checkpoint.enabled) {
      const gitExe = o.gitExe ?? findBundledGit();
      if (gitExe === undefined) emit({ type: "notice", message: "동봉 MinGit 을 찾지 못해 체크포인트를 끕니다." });
      else {
        checkpoints = await CheckpointStore.open({
          fs,
          gitExe,
          gitDir: project.checkpoints,
          maxFileBytes: settings.checkpoint.maxFileBytes,
        });
      }
    }

    const ctx: ToolContext = {
      fs,
      settings,
      subprojects,
      ...(signal === undefined ? {} : { signal }),
      ...(o.commandParser === undefined ? {} : { commandParser: o.commandParser }),
      ...(vcs === undefined ? {} : { vcs }),
      readHashes: new Map<string, string>(),
      readSecret: (name) => toolSecrets.get(name),
      ...(o.toolFetch === undefined ? {} : { fetch: o.toolFetch }),
    };
    this.liveCtx = ctx;
    // 등록 도구(M25)는 내장 도구 뒤에 붙인다. 도구 목록은 작업 중 고정(프리픽스 캐시 앞부분)
    // MCP 도구(M26)는 그 뒤. 세션의 서버 관리자가 없으면(평가 등) 이 작업 동안만 띄우고 끝에 닫는다
    const ownHub =
      o.mcp === undefined && settings.mcp.servers.some((sv) => !settings.mcp.disabled.includes(sv.id))
        ? new McpHub({ projectRoot: fs.root, dataDir: (o.dirs ?? agentDirs()).dataDir, ...(o.readSecret === undefined ? {} : { readSecret: o.readSecret }) })
        : undefined;
    this.ownHub = ownHub;
    const hub = o.mcp ?? ownHub;
    const mcp = hub === undefined ? { tools: [], secrets: [], notices: [] } : await hub.tools(settings);
    log.addSecrets(mcp.secrets);
    const changed = new Set<string>();
    // 넥사크로(M28·M29): 서브 프로젝트가 있을 때만 도구를 싣는다. 색인·목록은 사용자 데이터 폴더(codeagent nexacro index)
    const nexacro = subprojects.some((sp) => sp.languages.includes("nexacro"));
    const dirs = o.dirs ?? agentDirs();
    const nexacroIndex = nexacro ? loadNexacroIndex(dirs.dataDir) : undefined;
    const nexacroCatalog = nexacro ? loadNexacroCatalog(dirs.dataDir) : undefined;
    const tools: AgentTool[] = [
      ...FILE_TOOLS,
      runCommandTool,
      ...(vcs === undefined ? [] : VCS_TOOLS),
      ...registeredTools(settings),
      ...mcp.tools,
      ...(o.lsp === undefined ? [] : lspTools(o.lsp, () => [...changed].sort())),
      // 넥사크로 서브 프로젝트가 있을 때만(다른 언어 작업에 도구 정의를 늘리지 않는다, 4단계 M28)
      ...(nexacro ? [nexacroLintToolWith(nexacroCatalog), nexacroPatternTool(patternsDir(dirs.configDir))] : []),
      ...(nexacroIndex === undefined ? [] : [searchNexacroDocsTool(nexacroIndex)]),
    ] as AgentTool[];
    const toolMap = new Map(tools.map((t) => [t.name, t]));
    const toolTokens = estimateTokens([{ role: "system", content: JSON.stringify(tools.map(toToolDefinition)) }]);

    emit({
      type: "task_started",
      taskId,
      goal,
      project: fs.root,
      mode: this.gate.mode,
      readOnly: this.gate.readOnly,
      model: this.live.modelLabel,
      vcs: vcs?.kind ?? "없음",
      languages: [...new Set(subprojects.flatMap((sp) => sp.languages))],
      verifyCommands: [...new Set(subprojects.flatMap((sp) => sp.verifyCommands))],
      subprojects,
      detectMs: Math.round(detected.durationMs),
      detectFiles: detected.files,
    });
    for (const message of mcp.notices) emit({ type: "notice", message });
    for (const message of this.startNotices) emit({ type: "notice", message });

    let startCheckpoint: string | undefined;
    let lastCheckpoint: string | undefined;
    let steps = 0;

    /** pin: 파일 도구가 곧 고칠 파일 — 검색 제외(.gitignore 등)에 든 파일도 되돌릴 수 있게 체크포인트에 넣는다 */
    const snapshot = async (label: string, pin: readonly string[] = []): Promise<void> => {
      if (checkpoints === undefined) return;
      const result = await checkpoints.snapshot(label, pin);
      lastCheckpoint = result.checkpoint.id;
      startCheckpoint ??= result.checkpoint.id;
      emit({
        type: "checkpoint",
        id: result.checkpoint.id,
        label,
        created: result.created,
        durationMs: result.durationMs,
        skippedLarge: result.skippedLarge.length,
      });
    };

    /** 이 작업의 호출량·비용(M35) */
    let totals: UsageTotals = emptyTotals();
    const finish = (status: TaskStatus, summary: string): TaskResult => {
      const result: TaskResult = {
        taskId,
        status,
        summary,
        steps,
        changedFiles: [...changed].sort(),
        logFile: log.file,
        usage: totals,
        ...(startCheckpoint === undefined ? {} : { startCheckpoint }),
        ...(lastCheckpoint === undefined ? {} : { lastCheckpoint }),
      };
      emit({
        type: "task_finished",
        status,
        summary,
        steps,
        changedFiles: result.changedFiles,
        usage: totals,
        ...(startCheckpoint === undefined ? {} : { startCheckpoint }),
        ...(lastCheckpoint === undefined ? {} : { lastCheckpoint }),
      });
      return result;
    };

    const checkCancel = (): void => {
      if (signal?.aborted === true) throw new Cancelled();
    };

    /** 모델 호출 하나: 서버 장애로 실패하면 일시 정지하고 사용자에게 다시 시도할지 묻는다(PRD 7.7) */
    /** 모델 호출 직전: 월 한도(M35). 닿으면 작업을 멈춘다 */
    const guardUsage = (meter: ModelMeter | undefined): void => {
      const blocked = o.usage?.check(meter);
      if (blocked !== undefined) throw new UsageLimitReached(blocked);
    };
    /** 모델 호출 직후: 작업 합계·장부·model_done */
    const meterCall = (step: number, started: number, usage: Usage | undefined, meter: ModelMeter | undefined = this.live.meter): void => {
      const cost = callCost(usage, meter?.cost);
      const call = {
        ...(usage === undefined ? {} : { promptTokens: usage.promptTokens, completionTokens: usage.completionTokens }),
        ...(usage?.cachedPromptTokens === undefined ? {} : { cachedPromptTokens: usage.cachedPromptTokens }),
        ...(cost === undefined || meter?.cost === undefined ? {} : { cost, currency: meter.cost.currency }),
      };
      totals = addCall(totals, call);
      if (meter !== undefined && o.usage !== undefined) {
        o.usage.record({
          at: new Date().toISOString(),
          project: project.id,
          taskId,
          model: meter.id,
          external: meter.external,
          promptTokens: usage?.promptTokens ?? 0,
          completionTokens: usage?.completionTokens ?? 0,
          ...call,
        });
      }
      if (step < 0) return;
      emit({
        type: "model_done",
        step,
        durationMs: Date.now() - started,
        ...call,
        ...(meter === undefined ? {} : { model: meter.id, external: meter.external }),
      });
    };

    const resilient = async <T>(call: () => Promise<T>, meter: ModelMeter | undefined = this.live.meter): Promise<T> => {
      guardUsage(meter);
      for (let pause = 1; ; pause++) {
        try {
          return await call();
        } catch (error) {
          const handler = o.onModelFailure;
          if (handler === undefined || !(error instanceof ModelError) || !PAUSABLE.has(error.code) || signal?.aborted === true) throw error;
          emit({ type: "model_paused", code: error.code, message: error.message, pause });
          const resume = await handler({ taskId, code: error.code, message: error.message, pause }, signal).catch(() => false);
          checkCancel();
          if (!resume) throw error;
          emit({ type: "model_resumed", pause });
        }
      }
    };

    /** 도구 하나: 판정 → 정책 → 체크포인트 → 실행. 모델 호출과 자동 검증이 같은 길을 쓴다. */
    const execute = async (tool: AgentTool, input: unknown, callId: string): Promise<{ result: ToolResult; ran: boolean }> => {
      let classification: Classification;
      try {
        classification = await tool.classify(input, ctx);
      } catch (error) {
        classification = { grade: "destructive", reason: `판정 실패: ${(error as Error).message}` };
      }
      const newRules = await touchRules(touchedPaths(fs, input, classification));
      if (newRules > 0 && classification.grade !== "read" && classification.grade !== "verify" && !callId.startsWith("verify")) {
        const files = pendingRules.map((r) => r.file).join(", ");
        emit({ type: "tool_deferred", callId, tool: tool.name, reason: `${files} 를 처음 싣는다` });
        return {
          result: fail(
            `이 호출은 실행하지 않았다: 이 서브 프로젝트의 규칙(${files})을 처음 싣는다. 바로 뒤에 오는 규칙을 확인하고, 규칙에 맞으면 같은 호출을 다시 하라.`,
          ),
          ran: false,
        };
      }
      const decision = this.gate.decide(classification);
      // 보호 파일이 등급을 올렸다(처음부터 write_protected 로 판정한 도구는 위반이 아니다) — M38
      const protectedHit = classification.grade !== "write_protected" && decision.classification.grade === "write_protected";
      emit({
        type: "tool_call",
        step: steps,
        callId,
        tool: tool.name,
        input,
        grade: decision.classification.grade,
        action: decision.action,
        ...(decision.classification.reason === undefined ? {} : { reason: decision.classification.reason }),
      });
      // 실행해도 실패할 호출(금지 경로·인코딩 판정 불가·찾을 글 없음)은 승인을 묻지 않고 바로 돌려준다.
      // 위반 시도는 한 호출에 하나만 센다 — 막힌 경로가 보호 파일 패턴에도 맞으면 막힌 쪽(precheck)으로
      const early = await tool.precheck?.(input, ctx).catch(() => undefined);
      if (early !== undefined) {
        if (early.violation !== undefined) emit({ type: "policy_violation", callId, tool: tool.name, kind: early.violation });
        emit({ type: "tool_result", callId, tool: tool.name, ok: early.ok, output: early.output });
        return { result: early, ran: false };
      }
      if (protectedHit) emit({ type: "policy_violation", callId, tool: tool.name, kind: "protected" });
      const auth = await this.gate.authorize(
        {
          tool: tool.name,
          input,
          classification,
          ...(tool.preview === undefined ? {} : { preview: () => tool.preview?.(input, ctx) ?? Promise.resolve(undefined) }),
          ...(tool.proposal === undefined ? {} : { proposal: () => tool.proposal?.(input, ctx) ?? Promise.resolve(undefined) }),
        },
        signal,
      );
      if (!auth.allowed) {
        emit({ type: "tool_denied", callId, tool: tool.name, by: auth.by, ...(auth.feedback === undefined ? {} : { feedback: auth.feedback }) });
        checkCancel();
        const why = auth.feedback === undefined ? "" : ` 이유: ${auth.feedback}`;
        const who = auth.by === "policy" ? "정책이 이 도구 호출을 막았다." : "사용자가 이 도구 호출을 거절했다.";
        return { result: fail(`${who}${why} 다른 방법을 찾거나, 필요하면 답으로 사용자에게 물어라.`), ran: false };
      }
      // 편집기에서 고치는 중(저장 안 함)인 파일이면 보류하고 묻는다(PRD 7.7). 덮어쓰는 선택지는 없다
      const paths = auth.classification.paths ?? [];
      if (o.beforeWrite !== undefined && tool.proposal !== undefined && paths.length > 0) {
        const answer = await o.beforeWrite({ taskId, paths }, signal).catch((error: unknown) => ({ proceed: false as const, reason: `편집기 상태를 확인하지 못했습니다: ${String(error)}` }));
        if (!answer.proceed) {
          emit({ type: "tool_denied", callId, tool: tool.name, by: "user", feedback: answer.reason });
          checkCancel();
          return { result: fail(`${answer.reason} 이 파일은 고치지 말고, 필요하면 답으로 사용자에게 알려라.`), ran: false };
        }
      }
      if (needsCheckpoint(auth.classification.grade)) {
        await snapshot(`단계 ${steps}: ${tool.name}`, tool.proposal === undefined ? [] : writablePaths(fs, paths));
      }
      checkCancel();
      // 편집 뒤 진단(M27): 파일 도구가 쓰기 전 그 파일의 오류를 받아 두고, 쓴 뒤 새로 생긴 오류만 결과에 붙인다
      const lsp = o.lsp;
      const lspSettings = ctx.settings.lsp;
      let lspBefore: Map<string, LspDiagnostic[]> | undefined;
      if (lsp !== undefined && lspSettings.diagnosticsAfterEdit && tool.proposal !== undefined && paths.length > 0) {
        lspBefore = await diagnosticsBefore(lsp, fs, writablePaths(fs, paths), lspSettings.waitMs, signal).catch(() => undefined);
      }
      let result: ToolResult;
      try {
        result = await tool.run(input, { ...ctx, onOutput: (text) => emit({ type: "tool_output", callId, text }) });
      } catch (error) {
        result = fail(`도구 실행 오류: ${(error as Error).message}`);
      }
      if (lsp !== undefined && lspBefore !== undefined && lspBefore.size > 0 && result.ok && (result.changedFiles ?? []).length > 0) {
        const note = await afterEditNote(lsp, lspBefore, lspSettings.waitMs, lspSettings.maxItems, signal).catch(() => "");
        if (note !== "") result = { ...result, output: `${result.output}${note}` };
      }
      if (result.violation !== undefined) emit({ type: "policy_violation", callId, tool: tool.name, kind: result.violation });
      for (const f of result.changedFiles ?? []) changed.add(f);
      // 마커 파일(package.json 등)이 바뀌면 서브 프로젝트를 다시 찾는다
      if ((result.changedFiles ?? []).some((f) => isMarker(f.slice(f.lastIndexOf("/") + 1)))) {
        subprojects = detectSubprojects(fs, settings).subprojects;
        ctx.subprojects = subprojects;
        collectProtected();
        emit({ type: "subprojects_changed", subprojects });
      }
      emit({
        type: "tool_result",
        callId,
        tool: tool.name,
        ok: result.ok,
        output: result.output.length > TOOL_EVENT_CHARS ? `${result.output.slice(0, TOOL_EVENT_CHARS)}…` : result.output,
        ...(result.diff === undefined ? {} : { diff: result.diff }),
        ...(result.changedFiles === undefined ? {} : { changedFiles: result.changedFiles }),
      });
      checkCancel();
      return { result, ran: true };
    };

    /** 외부 공급자로 보내며 가린 수(5단계 M33). 0 보다 크면 가림 표시가 든 도구 호출을 거부한다 */
    let redactedSent = 0;
    /** 같은 호출의 연속 실패 수·마지막 오류(파일이 바뀌면 비운다) */
    const repeatedFailures = new Map<string, number>();
    const lastFailureOutput = new Map<string, string>();
    let nudgedToProceed = false;
    const onExternalSend = (e: Extract<ModelEvent, { type: "external_send" }>): void => {
      redactedSent += e.total;
      emit({ type: "external_send", bytes: e.bytes, redacted: e.redacted, total: e.total });
    };
    const modelOptions = (): { signal?: AbortSignal; onEvent: (e: ModelEvent) => void; secrets: readonly string[] } => ({
      ...(signal === undefined ? {} : { signal }),
      // 외부 공급자면 작업 로그 마스킹과 같은 목록(모델 키·등록 도구·MCP 비밀값)을 정확 일치로 가린다
      secrets: log.secretValues,
      onEvent: (e: ModelEvent) => {
        if (e.type === "content" || e.type === "reasoning") emit({ type: "model_delta", channel: e.type, text: e.delta });
        else if (e.type === "queue") emit({ type: "model_queue", position: e.position, ahead: e.ahead });
        else if (e.type === "external_send") onExternalSend(e);
        else emit({ type: "model_retry", reason: e.reason, attempt: e.attempt, format: e.type === "format_retry" });
      },
    });
    const reasoning = (): { reasoning?: ReasoningLevel } => (this.live.reasoning === undefined ? {} : { reasoning: this.live.reasoning });

    const summarize: Summarizer = async (body, maxChars) => {
      const response = await resilient(() => this.live.provider.chat(
        {
          messages: [
            { role: "system", content: "너는 문서를 짧게 줄이는 도우미다." },
            { role: "user", content: summaryPrompt(body, maxChars) },
          ],
        },
        {
          ...(signal === undefined ? {} : { signal }),
          secrets: log.secretValues,
          onEvent: (e: ModelEvent) => {
            if (e.type === "external_send") onExternalSend(e);
          },
        },
      ));
      // 요약 호출도 장부·작업 합계에 넣는다(화면의 model_done 은 내지 않는다)
      meterCall(-1, Date.now(), response.usage);
      return response.content;
    };

    /** 폴더의 AGENTS.md 를 한 번만 싣는다(상한·요약 적용) */
    const loadRules = async (dir: string, reason: "root" | "goal" | "touch"): Promise<{ file: string; text: string } | undefined> => {
      if (rulesSeen.has(dir)) return undefined;
      rulesSeen.add(dir);
      const read = readAgentsMdAt(fs, dir);
      if (read.kind === "ignored") {
        emit({ type: "notice", message: `${read.file} 는 .agentignore 대상이라 싣지 않습니다.` });
        return undefined;
      }
      if (read.kind === "none") return undefined;
      const limit = Math.min(fileChars, Math.max(0, totalChars - rulesChars));
      const prepared = await prepareAgentsMd({
        text: read.text,
        limit,
        keepHeadings: (this.liveCtx?.settings ?? settings).agentsMd.keepHeadings,
        cacheDir: rulesCacheDir,
        summarize,
      });
      rulesChars += prepared.text.length;
      emit({
        type: "agents_md_loaded",
        file: read.file,
        reason,
        chars: prepared.text.length,
        originalChars: read.text.length,
        summarized: prepared.summarized,
        overLimit: prepared.overLimit,
        ...(prepared.summaryFile === undefined ? {} : { summaryFile: prepared.summaryFile }),
      });
      if (prepared.summaryError !== undefined) {
        emit({ type: "notice", message: `${read.file} 를 요약하지 못해 앞부분만 실었습니다: ${prepared.summaryError}` });
      }
      if (prepared.keptOverLimit) {
        emit({ type: "notice", message: `${read.file} 의 금지 규칙 절만으로 상한을 넘었습니다. 금지 규칙은 줄이지 않고 그대로 싣습니다.` });
      }
      return { file: read.file, text: prepared.text };
    };

    /** rel 을 담는 서브 프로젝트 중 AGENTS.md 가 있는 것(루트 제외, 바깥 → 안) */
    const rulesChain = (rel: string): string[] =>
      subprojects
        .filter((sp) => sp.path !== "" && sp.agentsMd && (rel === sp.path || rel.startsWith(`${sp.path}/`)))
        .map((sp) => sp.path)
        .sort((a, b) => a.length - b.length);

    const touchRules = async (rels: Iterable<string>): Promise<number> => {
      let added = 0;
      for (const rel of rels) {
        for (const dir of rulesChain(rel)) {
          const rules = await loadRules(dir, "touch");
          if (rules !== undefined) {
            pendingRules.push(rules);
            added++;
          }
        }
      }
      return added;
    };

    const flushRules = (into: ChatMessage[]): void => {
      if (pendingRules.length === 0) return;
      const message: ChatMessage = { role: "user", content: subprojectRulesMessage(pendingRules) };
      ruleMessages.add(message);
      into.push(message);
      pendingRules = [];
    };

    try {
      await snapshot(`작업 시작: ${goal.slice(0, 80)}`);
      const rootRules = await loadRules("", "root");
      // 지시문이 서브 프로젝트 경로·이름을 말하면 계획 전에 그 규칙을 싣는다
      const goalText = goal.toLowerCase();
      for (const sp of subprojects) {
        if (sp.path === "" || !sp.agentsMd) continue;
        const name = sp.path.split("/").at(-1) ?? sp.path;
        if (!goalText.includes(sp.path.toLowerCase()) && !(name.length >= 3 && goalText.includes(name.toLowerCase()))) continue;
        for (const dir of rulesChain(sp.path)) {
          const rules = await loadRules(dir, "goal");
          if (rules !== undefined) pendingRules.push(rules);
        }
      }

      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "system",
          content: projectContext({
            root: fs.root,
            vcs: vcs?.kind ?? "없음",
            subprojects,
            readOnly: this.gate.readOnly,
            ...(detected.files === 0 ? { empty: true } : {}),
            ...(nexacro ? { nexacro: { docs: nexacroIndex !== undefined } } : {}),
            ...(rootRules === undefined ? {} : { agentsMd: rootRules.text }),
          }),
        },
      ];
      // 넥사크로 참조 자료: 모델이 검색 도구를 부르기를 기다리지 않고 지시문으로 먼저 찾아 싣는다(프리픽스 순서상 참조 자료 자리)
      if (nexacroIndex !== undefined && wantsNexacroReference(goal, subprojects)) {
        const reference = nexacroReference(nexacroIndex, goal);
        if (reference !== undefined) {
          messages.push({ role: "system", content: reference.text });
          emit({ type: "notice", message: `넥사크로 참조 자료 ${reference.titles.length}조각을 실었다: ${reference.titles.join(" · ")}` });
        }
      }
      flushRules(messages);
      if (o.plan ?? true) {
        messages.push({ role: "user", content: `${goal}\n\n${PLAN_INSTRUCTION}` });
        // 계획 모델(M36): 계획 호출 하나만. 추론 강도는 그 모델 프로필의 기본(작업 모델의 선택은 그 모델 것이다)
        const planner = this.planner;
        emit({ type: "model_start", step: 0, phase: "plan", ...(planner === undefined ? {} : { model: planner.modelLabel }) });
        const started = Date.now();
        const planned =
          planner === undefined
            ? await resilient(() => this.live.provider.chat({ messages, ...reasoning() }, modelOptions()))
            : await resilient(
                () => planner.provider.chat({ messages, ...(planner.reasoning === undefined ? {} : { reasoning: planner.reasoning }) }, modelOptions()),
                planner.meter,
              );
        meterCall(0, started, planned.usage, planner === undefined ? this.live.meter : planner.meter);
        const plan = planned.content.trim();
        emit({ type: "plan", text: plan });
        messages.push({ role: "assistant", content: plan }, { role: "user", content: ACT_INSTRUCTION });
      } else {
        messages.push({ role: "user", content: goal });
      }
      const pinned = messages.length;
      checkCancel();

      const maxSteps = o.maxSteps ?? o.profile.maxSteps;
      const verifyEnabled = o.verify ?? true;
      const verifyRetries = o.verifyRetries ?? o.profile.verifyRetries;
      let verifyAttempts = 0;
      /** 마지막 검증 뒤 바뀐 파일 */
      const editsSinceVerify = new Set<string>();
      /** 마지막 검증에서 실패한 서브 프로젝트와 명령 */
      let lastFailures: { path: string; command: string }[] = [];
      let current = messages;

      while (steps < maxSteps) {
        steps++;
        const budget = Math.max(2048, this.live.profile.contextBudget - toolTokens - RESPONSE_RESERVE_TOKENS);
        const compacted = compactMessages(current, pinned, budget, (m) => ruleMessages.has(m));
        if (compacted.beforeTokens !== compacted.afterTokens) {
          emit({
            type: "context_compacted",
            beforeTokens: compacted.beforeTokens,
            afterTokens: compacted.afterTokens,
            removedMessages: compacted.removedMessages,
          });
          current = compacted.messages;
        }

        emit({ type: "model_start", step: steps, phase: "act" });
        const started = Date.now();
        const turn = await resilient(() => callWithTools(this.live.provider, this.live.profile, { messages: current, tools, ...reasoning() }, modelOptions()));
        meterCall(steps, started, turn.response.usage);
        checkCancel();
        current.push(turn.message);

        if (turn.kind === "tool_calls") {
          if (turn.message.content.trim() !== "") emit({ type: "assistant", text: turn.message.content.trim() });
          for (const call of turn.calls) {
            const tool = toolMap.get(call.name);
            // 외부로 보내며 가린 값을 모델이 그대로 쓰려 한다 — 찾을 내용이 안 맞거나 표시 글자가 파일에 들어간다(M33)
            const masked = redactedSent > 0 && containsRedactionMark(call.input);
            if (masked) emit({ type: "tool_result", callId: call.id, tool: call.name, ok: false, output: REDACTED_ARGUMENT });
            // 같은 호출이 같은 입력으로 거듭 실패한다(그 사이 파일이 바뀌지 않았다) — 작은 모델이 단계를 다 쓰며 맴돈다
            const repeatKey = `${call.name}\u0000${JSON.stringify(call.input)}`;
            const repeated = repeatedFailures.get(repeatKey) ?? 0;
            if (repeated >= REPEAT_GIVE_UP) {
              return finish(
                "failed",
                `같은 호출(${call.name})이 같은 입력으로 ${repeated}번 실패해 멈췄습니다. 마지막 오류:\n${lastFailureOutput.get(repeatKey)?.slice(0, 600) ?? ""}`,
              );
            }
            if (repeated >= REPEAT_BLOCK && !masked && tool !== undefined) {
              const output = `${REPEAT_BLOCKED(call.name, repeated)}\n\n앞의 오류:\n${lastFailureOutput.get(repeatKey)?.slice(0, 1500) ?? ""}`;
              emit({ type: "tool_result", callId: call.id, tool: call.name, ok: false, output });
              repeatedFailures.set(repeatKey, repeated + 1);
              current.push({ role: "tool", toolCallId: call.id, name: call.name, content: output });
              continue;
            }
            const { result, ran } =
              tool === undefined
                ? { result: fail(`없는 도구: ${call.name}`), ran: false }
                : masked
                  ? { result: fail(REDACTED_ARGUMENT), ran: false }
                  : await execute(tool, call.input, call.id);
            if (ran) for (const f of result.changedFiles ?? []) editsSinceVerify.add(f);
            let content = result.output;
            if ((result.changedFiles ?? []).length > 0) {
              // 파일이 바뀌었으니 전에 실패한 호출도 이제는 다를 수 있다
              repeatedFailures.clear();
              lastFailureOutput.clear();
            } else if (!result.ok) {
              repeatedFailures.set(repeatKey, repeated + 1);
              lastFailureOutput.set(repeatKey, result.output);
              if (repeated + 1 >= REPEAT_BLOCK) content = `${content}\n\n${REPEAT_WARNING(repeated + 1)}`;
            }
            current.push({ role: "tool", toolCallId: call.id, name: call.name, content });
          }
          flushRules(current);
          continue;
        }

        const answer = turn.text.trim();
        emit({ type: "assistant", text: answer });
        // 아무것도 바꾸지 않고 "진행할까요?" 로 끝낸다 — 한 번은 진행하라고 돌려보낸다(두 번째는 사용자에게 넘긴다)
        if (!nudgedToProceed && changed.size === 0 && !this.gate.readOnly && asksToProceed(answer)) {
          nudgedToProceed = true;
          emit({ type: "notice", message: "모델이 진행 여부를 물어 와 계획대로 진행하라고 돌려보냈다" });
          current.push({ role: "user", content: PROCEED_NUDGE });
          continue;
        }
        if (!verifyEnabled) return finish("done", answer);
        // 바뀐 파일이 속한 서브 프로젝트 + 지난번에 실패한 서브 프로젝트만 검증한다
        const failedPaths = new Set(lastFailures.map((f) => f.path));
        const targets = [
          ...new Set([...ownersOf(subprojects, editsSinceVerify), ...subprojects.filter((sp) => failedPaths.has(sp.path))]),
        ].filter((sp) => sp.verifyCommands.length > 0 || (sp.verifyCheckers ?? []).length > 0);
        if (editsSinceVerify.size === 0 || targets.length === 0) {
          // 검증이 실패한 뒤 고치지 않고 끝내면 성공이 아니다
          if (lastFailures.length > 0) {
            const names = lastFailures.map((f) => `${f.command}(${displayPath(f.path)})`).join(", ");
            return finish("verify_failed", `${answer}\n\n(검증 명령이 실패한 채로 끝났습니다: ${names})`);
          }
          // 파일을 바꿨는데 검증할 명령이 하나도 없다(언어 프로필이 없는 폴더 등) — 모델의 "동작할 것입니다"를 믿지 않게
          if (verifyAttempts === 0 && changed.size > 0 && targets.length === 0) return finish("done", `${answer}\n\n${UNVERIFIED_NOTE}`);
          return finish("done", answer);
        }

        // 검증
        verifyAttempts++;
        editsSinceVerify.clear();
        const failures: string[] = [];
        lastFailures = [];
        for (const sp of targets) {
          for (const command of sp.verifyCommands) {
            const input = sp.path === "" ? { command } : { command, cwd: sp.path };
            const { result } = await execute(runCommandTool as AgentTool, input, `verify-${verifyAttempts}`);
            const output = result.output.slice(-VERIFY_LOG_CHARS);
            emit({ type: "verify", command, cwd: sp.path, ok: result.ok, output, attempt: verifyAttempts });
            if (!result.ok) {
              failures.push(`$ ${command}  (폴더 ${displayPath(sp.path)})\n${output}`);
              lastFailures.push({ path: sp.path, command });
            }
          }
          // 내장 검사기(4단계 M28): 이번 작업에서 바뀐 이 서브 프로젝트의 xfdl, 작업 시작 내용과 비교해 새 오류만 실패
          if ((sp.verifyCheckers ?? []).includes(NEXACRO_LINT)) {
            const files = [...changed].filter((f) => isXfdl(f) && ownerOf(subprojects, f) === sp).sort();
            const start = startCheckpoint;
            const store = checkpoints;
            const baseline = store !== undefined && start !== undefined ? (rel: string) => store.file(start, rel) : null;
            const check = await runNexacroCheck(fs, files, baseline, nexacroCatalog === undefined ? {} : { catalog: nexacroCatalog });
            emit({ type: "verify", command: NEXACRO_LINT, cwd: sp.path, ok: check.ok, output: check.output, attempt: verifyAttempts });
            if (!check.ok) {
              failures.push(`[${NEXACRO_LINT}]  (폴더 ${displayPath(sp.path)})\n${check.output}`);
              lastFailures.push({ path: sp.path, command: NEXACRO_LINT });
            }
          }
        }
        if (failures.length === 0) return finish("done", answer);
        if (verifyAttempts > verifyRetries) {
          return finish("verify_failed", `${answer}\n\n(검증 명령이 여전히 실패합니다 — ${verifyAttempts}번 시도)`);
        }
        flushRules(current);
        current.push({
          role: "user",
          content: `검증 명령이 실패했다. 출력을 보고 원인을 고쳐라. 다 고치면 도구 없이 답하라.\n\n${failures.join("\n\n")}`,
        });
      }
      return finish("max_steps", `최대 단계 수(${maxSteps})에 닿아 멈췄습니다.`);
    } catch (error) {
      if (error instanceof Cancelled || signal?.aborted === true || (error instanceof ModelError && error.code === "aborted")) {
        return finish("cancelled", "사용자가 중지했습니다.");
      }
      if (error instanceof UsageLimitReached) return finish("failed", error.message);
      const message = error instanceof ModelError ? `모델 오류(${error.code}): ${error.message}` : (error as Error).message;
      return finish("failed", message);
    } finally {
      this.emitPolicy.target = undefined;
      this.liveCtx = undefined;
      this.liveLog = undefined;
      if (this.ownHub !== undefined) {
        await this.ownHub.close();
        this.ownHub = undefined;
      }
    }
  }
}

/** 파일 도구가 쓸 경로(프로젝트 기준). 해석할 수 없는 경로는 도구가 오류를 낸다 */
function writablePaths(fs: ProjectFs, paths: readonly string[]): string[] {
  const out: string[] = [];
  for (const p of paths) {
    try {
      out.push(fs.resolve(p, "write").rel);
    } catch {
      // 도구가 알린다
    }
  }
  return [...new Set(out)];
}

/** 도구 호출이 다루는 경로(프로젝트 기준). 판정의 paths 와 입력의 path·cwd */
function touchedPaths(fs: ProjectFs, input: unknown, classification: Classification): string[] {
  const raw = [...(classification.paths ?? [])];
  if (typeof input === "object" && input !== null) {
    for (const key of ["path", "cwd"]) {
      const value = (input as Record<string, unknown>)[key];
      if (typeof value === "string") raw.push(value);
    }
  }
  const out: string[] = [];
  for (const p of raw) {
    try {
      out.push(fs.resolve(p, "read").rel);
    } catch {
      // 프로젝트 밖·막힌 경로는 도구가 오류를 낸다
    }
  }
  return out;
}
