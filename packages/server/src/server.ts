/**
 * 코어 서버(3단계 계획 M17): JSON-RPC 연결 하나 = 프로젝트 세션 하나. 확장이 보낸 값은 protocol 스키마로 검사하고,
 * 조립·정책은 코어(ProjectSession)에 맡긴다 — 서버는 메시지를 옮기기만 한다.
 */
import { existsSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  allowedModes,
  resolveModel,
  POLICY_TABLE,
  deleteTask,
  DEFAULT_TEMPLATE,
  PolicyGate,
  ProtectedFiles,
  ROOT_TEMPLATE,
  SecretStore,
  TEMPLATE_ORDER,
  describeSettings,
  detectSubprojects,
  draftAgentsMd,
  openVcs,
  secretsDir,
  settingsFile,
  validateSetting,
  workspaceSettingsFile,
  writeFileTool,
  writeUserSetting,
  addModelConnection,
  removeModelConnection,
  loadSettings,
  CheckpointStore,
  ModelError,
  ProjectFs,
  ProjectSession,
  SettingsError,
  PathError,
  VERSION,
  agentDirs,
  decodeText,
  describeQueue,
  listTasks,
  readTask,
  findBundledGit,
  probeGateway,
  registeredSecretNames,
  type EditorLsp,
  type ModelFailure,
  mcpSecretNames,
  projectDirs,
  type AgentDirs,
  type ApprovalAnswer,
  type Approver,
  type EffectiveSettings,
  type ProviderDeps,
  type TaskEvent,
  type ToolContext,
  autoApplicable,
  listPatterns,
  patternsDir,
  type RuleCandidate,
  preparePattern,
} from "@codeagent/core";
import {
  EditorLspDiagnosticsResultSchema,
  EditorLspLocationsResultSchema,
  type EditorLspDiagnosticsParams,
  type EditorLspPositionParams,
  ApprovalResponseSchema,
  AuthCheckParamsSchema,
  ConfigUpdateParamsSchema,
  ConfigModelAddParamsSchema,
  ConfigModelRemoveParamsSchema,
  type ConfigModelAddResult,
  type ConfigModelRemoveResult,
  type ConfigModelListResult,
  ConfigValidateParamsSchema,
  SecretLegacyParamsSchema,
  TemplatePrepareParamsSchema,
  RulesApplyParamsSchema,
  RulesDismissParamsSchema,
  type RulesApplyResult,
  type AgentsMdInitResult,
  type AuthCheckResult,
  type ConfigDescribeResult,
  type ConfigValidateResult,
  type SecretLegacyResult,
  type TemplateListResult,
  type TemplatePrepareResult,
  CheckpointDiffParamsSchema,
  CheckpointFileParamsSchema,
  CheckpointListParamsSchema,
  CheckpointRestoreParamsSchema,
  ConfigSetParamsSchema,
  ErrorCodes,
  InitializeParamsSchema,
  Methods,
  PROTOCOL_VERSION,
  QueueStatusParamsSchema,
  SecretGetResultSchema,
  EditorConfirmOverwriteResultSchema,
  TaskModelPausedResultSchema,
  TaskExternalConsentResultSchema,
  EditorDirtyFilesResultSchema,
  TaskCancelParamsSchema,
  TaskHistoryParamsSchema,
  TaskLogParamsSchema,
  TaskDeleteParamsSchema,
  InlineEditParamsSchema,
  CheckpointCreateParamsSchema,
  ModelCheckParamsSchema,
  UsageSummaryParamsSchema,
  type ModelCheckResult,
  type UsageSummaryResult,
  type ProjectStatusResult,
  type McpTestResult,
  type InlineEditResult,
  type CheckpointCreateResult,
  CheckpointRestoreFileParamsSchema,
  type CheckpointRestoreFileResult,
  type TaskDeleteResult,
  TaskStartParamsSchema,
  describeIssues,
  type CheckpointFileResult,
  type TaskHistoryResult,
  type TaskLogResult,
  type CheckpointDiffResult,
  type CheckpointListResult,
  type CheckpointRestoreResult,
  type ConfigChangedParams,
  type ConfigSetResult,
  type InitializeResult,
  type ModelSummary,
  type QueueStatusResult,
  type SecretGetParams,
  type EditorConfirmOverwriteParams,
  type TaskModelPausedParams,
  type TaskExternalConsentParams,
  type EditorDirtyFilesParams,
  type SettingsSummary,
  type TaskEventParams,
  type TaskFinishedParams,
  type TaskStartResult,
} from "@codeagent/protocol";
import { CancellationTokenSource, ResponseError, type MessageConnection } from "vscode-jsonrpc/node";
import type { z } from "zod";

export interface CoreServerOptions {
  dirs?: AgentDirs;
  /** 모델 호출 의존성(시험용 fetch 등). 비밀값 읽기는 서버가 정한다 */
  providerDeps?: Omit<ProviderDeps, "readSecret">;
  /** 체크포인트용 git(기본: 동봉 MinGit) */
  gitExe?: string;
  /** 설정 파일 감시 주기(시험용) */
  watchIntervalMs?: number;
  /** shutdown 이나 연결 끊김으로 정리를 마쳤을 때 */
  onExit?: () => void;
}

interface RunningTask {
  id: string;
  controller: AbortController;
  done: Promise<void>;
}

/** 작업 취소 뒤 정리를 기다리는 최대 시간 */
const SHUTDOWN_WAIT_MS = 10_000;

function parse<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const result = schema.safeParse(value ?? undefined);
  if (!result.success) throw new ResponseError(ErrorCodes.invalidParams, describeIssues(result.error));
  return result.data;
}

function toResponseError(error: unknown): ResponseError<void> {
  if (error instanceof ResponseError) return error as ResponseError<void>;
  if (error instanceof SettingsError) return new ResponseError(ErrorCodes.settings, error.message);
  if (error instanceof ModelError) return new ResponseError(ErrorCodes.model, error.message);
  return new ResponseError(ErrorCodes.internal, error instanceof Error ? error.message : String(error));
}

export function summarize(effective: EffectiveSettings, trusted: boolean): SettingsSummary {
  const s = effective.settings;
  const models: ModelSummary[] = s.models.map((m) => {
    const profile = s.profiles[m.profile];
    const levels = profile === undefined ? [] : (Object.keys(profile.reasoning.levels) as ModelSummary["reasoningLevels"]);
    return {
      id: m.id,
      model: m.model,
      profile: m.profile,
      external: m.external,
      reasoningLevels: levels,
      ...(m.label === undefined ? {} : { label: m.label }),
      ...(profile === undefined ? {} : { defaultReasoning: profile.reasoning.default }),
      ...(m.secret === undefined ? {} : { secret: m.secret }),
      ...(profile === undefined ? {} : { contextBudget: profile.contextBudget }),
    };
  });
  const ws = effective.workspace;
  return {
    models,
    defaultModel: s.defaultModel,
    defaultMode: s.policy.defaultMode,
    allowedModes: allowedModes(s, trusted),
    policy: { ...POLICY_TABLE } as SettingsSummary["policy"] & object,
    ...(ws === undefined
      ? {}
      : {
          workspace: {
            file: ws.file,
            present: ws.present,
            skipped: ws.skipped,
            applied: ws.applied,
            rejected: ws.rejected.map((r) => ({ key: r.key, reason: r.reason })),
            ...(ws.error === undefined ? {} : { error: ws.error }),
          },
        }),
  };
}

export class CoreServer {
  private session: ProjectSession | undefined;
  private task: RunningTask | undefined;
  /** 마지막 작업의 규칙 후보(4단계 M30) — 반영·버리기 전까지 */
  private rules: { taskId: string; candidates: Map<string, RuleCandidate> } | undefined;
  /** 확장이 secret/get 에 답하면 비밀값을 여기(메모리)에만 둔다 */
  private hostSecrets = false;
  private readonly secretCache = new Map<string, string>();
  private disposed = false;
  private readonly dirs: AgentDirs;

  constructor(
    private readonly connection: MessageConnection,
    private readonly options: CoreServerOptions = {},
  ) {
    this.dirs = options.dirs ?? agentDirs();
    const handle = <T>(method: string, fn: (params: unknown) => T | Promise<T>): void => {
      connection.onRequest(method, async (params: unknown) => {
        try {
          return await fn(params);
        } catch (error) {
          throw toResponseError(error);
        }
      });
    };
    handle(Methods.initialize, (p) => this.initialize(p));
    handle(Methods.shutdown, () => this.shutdown());
    handle(Methods.taskStart, (p) => this.startTask(p));
    handle(Methods.configSet, (p) => this.configSet(p));
    handle(Methods.queueStatus, (p) => this.queueStatus(p));
    handle(Methods.checkpointList, (p) => this.checkpointList(p));
    handle(Methods.checkpointDiff, (p) => this.checkpointDiff(p));
    handle(Methods.checkpointRestore, (p) => this.checkpointRestore(p));
    handle(Methods.checkpointFile, (p) => this.checkpointFile(p));
    handle(Methods.taskHistory, (p) => this.taskHistory(p));
    handle(Methods.taskLog, (p) => this.taskLog(p));
    handle(Methods.configDescribe, () => this.configDescribe());
    handle(Methods.configValidate, (p) => this.configValidate(p));
    handle(Methods.configUpdate, (p) => this.configUpdate(p));
    handle(Methods.authCheck, (p) => this.authCheck(p));
    handle(Methods.configModelAdd, (p) => this.configModelAdd(p));
    handle(Methods.configModelRemove, (p) => this.configModelRemove(p));
    handle(Methods.configModelList, () => this.configModelList());
    handle(Methods.secretLegacy, (p) => this.secretLegacy(p));
    handle(Methods.templateList, () => this.templateList());
    handle(Methods.templatePrepare, (p) => this.templatePrepare(p));
    handle(Methods.agentsMdInit, () => this.agentsMdInit());
    handle(Methods.rulesApply, (p) => this.rulesApply(p));
    handle(Methods.rulesDismiss, (p) => this.rulesDismiss(p));
    handle(Methods.checkpointRestoreFile, (p) => this.checkpointRestoreFile(p));
    handle(Methods.taskDelete, (p) => this.taskDelete(p));
    handle(Methods.checkpointCreate, (p) => this.checkpointCreate(p));
    handle(Methods.usageSummary, (p) => this.usageSummary(p));
    handle(Methods.projectStatus, (): ProjectStatusResult => this.requireSession().projectStatus());
    handle(Methods.mcpTest, async (): Promise<McpTestResult> => {
      await this.refreshSecrets();
      return { servers: await this.requireSession().mcpTest() };
    });
    connection.onRequest(Methods.modelCheck, async (params: unknown, token) => {
      const controller = new AbortController();
      const sub = token.onCancellationRequested(() => controller.abort());
      try {
        const session = this.requireSession();
        const parsed = parse(ModelCheckParamsSchema, params);
        await this.refreshSecrets();
        const result: ModelCheckResult = await session.checkModel(parsed.id, controller.signal);
        return result;
      } catch (error) {
        throw toResponseError(error);
      } finally {
        sub.dispose();
      }
    });
    // 인라인 편집은 요청 취소(편집기에서 Esc)를 모델 호출까지 넘긴다
    connection.onRequest(Methods.editInline, async (params: unknown, token) => {
      const controller = new AbortController();
      const sub = token.onCancellationRequested(() => controller.abort());
      try {
        return await this.editInline(params, controller.signal);
      } catch (error) {
        if (error instanceof PathError) throw new ResponseError(ErrorCodes.invalidParams, `${error.message}`);
        throw toResponseError(error);
      } finally {
        sub.dispose();
      }
    });
    connection.onNotification(Methods.taskCancel, (p: unknown) => {
      const parsed = TaskCancelParamsSchema.safeParse(p);
      if (parsed.success && this.task?.id === parsed.data.taskId) this.task.controller.abort();
    });
    connection.onClose(() => void this.dispose());
  }

  private requireSession(): ProjectSession {
    if (this.session === undefined) throw new ResponseError(ErrorCodes.notInitialized, "initialize 를 먼저 보내야 합니다");
    return this.session;
  }

  private async initialize(raw: unknown): Promise<InitializeResult> {
    const params = parse(InitializeParamsSchema, raw);
    if (params.protocolVersion !== PROTOCOL_VERSION) {
      throw new ResponseError(ErrorCodes.protocolMismatch, `규약 버전이 다릅니다: 확장 ${params.protocolVersion}, 코어 ${PROTOCOL_VERSION}`);
    }
    if (this.session !== undefined) throw new ResponseError(ErrorCodes.invalidParams, "이미 세션이 열려 있습니다");
    let root: string;
    try {
      root = realpathSync.native(params.projectRoot);
      if (!statSync(root).isDirectory()) throw new Error("폴더가 아닙니다");
    } catch {
      throw new ResponseError(ErrorCodes.invalidParams, `프로젝트 폴더를 찾을 수 없습니다: ${params.projectRoot}`);
    }
    this.hostSecrets = params.capabilities.secrets === true;
    const providerDeps: ProviderDeps = {
      ...this.options.providerDeps,
      ...(this.hostSecrets ? { readSecret: (name: string) => this.secretCache.get(name) } : {}),
    };
    this.session = new ProjectSession({
      projectRoot: root,
      trusted: params.trusted,
      dirs: this.dirs,
      approver: this.approve,
      providerDeps,
      onReload: (change) => {
        const notice: ConfigChangedParams = {
          settings: summarize(change.effective, params.trusted),
          selection: this.session?.chosen ?? {},
          applied: change.applied,
          rejected: change.rejected,
          ...(change.error === undefined ? {} : { error: change.error }),
        };
        void this.connection.sendNotification(Methods.configChanged, notice);
      },
      ...(params.capabilities.editor === true ? { beforeWrite: this.beforeWrite } : {}),
      ...(params.capabilities.lsp === true ? { lsp: this.lsp } : {}),
      ...(params.capabilities.modelPause === true ? { onModelFailure: this.onModelFailure } : {}),
      ...(params.capabilities.externalConsent === true ? { onExternalConsent: this.onExternalConsent } : {}),
      ...(this.options.gitExe === undefined ? {} : { gitExe: this.options.gitExe }),
      ...(this.options.watchIntervalMs === undefined ? {} : { watchIntervalMs: this.options.watchIntervalMs }),
    });
    await this.refreshSecrets();
    return {
      protocolVersion: PROTOCOL_VERSION,
      coreVersion: VERSION,
      projectRoot: root,
      trusted: params.trusted,
      settings: summarize(this.session.effective, params.trusted),
      selection: this.session.chosen,
    };
  }

  /** 설정의 모델 연결이 쓰는 비밀값을 확장에서 받아 메모리에 둔다(작업 시작마다 — 그 사이 로그인했을 수 있다) */
  private async refreshSecrets(): Promise<void> {
    if (!this.hostSecrets || this.session === undefined) return;
    const settings = this.session.effective.settings;
    // 모델 연결과 등록 도구(http, 4단계 M25)의 토큰
    const names = [...new Set([...settings.models.flatMap((m) => (m.secret === undefined ? [] : [m.secret])), ...registeredSecretNames(settings), ...mcpSecretNames(settings)])];
    if (names.length === 0) return;
    const request: SecretGetParams = { names };
    const parsed = SecretGetResultSchema.safeParse(await this.connection.sendRequest(Methods.secretGet, request));
    if (!parsed.success) throw new ResponseError(ErrorCodes.internal, `secret/get 응답이 잘못됐습니다: ${describeIssues(parsed.error)}`);
    this.secretCache.clear();
    for (const [name, value] of Object.entries(parsed.data.values)) {
      if (value !== null && value !== "") this.secretCache.set(name, value);
    }
  }

  /**
   * 파일 도구가 쓰기 직전(3단계 M23, PRD 7.7): 편집기에서 저장하지 않은 변경이 있는 파일이면 보류하고 묻는다.
   * 답은 저장 후 진행 / 에이전트 수정 취소 둘뿐 — 저장하지 않은 내용을 덮어쓰는 선택지는 없다.
   */
  private readonly beforeWrite = async (request: { taskId: string; paths: string[] }, signal?: AbortSignal): Promise<{ proceed: true } | { proceed: false; reason: string }> => {
    const dirtyParams: EditorDirtyFilesParams = { paths: request.paths };
    const dirty = EditorDirtyFilesResultSchema.safeParse(await this.connection.sendRequest(Methods.editorDirtyFiles, dirtyParams));
    if (!dirty.success) return { proceed: false, reason: `editor/dirtyFiles 응답이 잘못됐습니다: ${describeIssues(dirty.error)}` };
    if (dirty.data.dirty.length === 0) return { proceed: true };
    const source = new CancellationTokenSource();
    const onAbort = (): void => source.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const confirmParams: EditorConfirmOverwriteParams = { taskId: request.taskId, paths: dirty.data.dirty };
      const raw: unknown = await this.connection.sendRequest(Methods.editorConfirmOverwrite, confirmParams, source.token);
      const answer = EditorConfirmOverwriteResultSchema.safeParse(raw);
      if (answer.success && answer.data.choice === "saved") {
        // 저장했다고 답했어도 다시 본다 — 여전히 수정 중이면 진행하지 않는다
        const again = EditorDirtyFilesResultSchema.safeParse(await this.connection.sendRequest(Methods.editorDirtyFiles, dirtyParams));
        if (again.success && again.data.dirty.length === 0) return { proceed: true };
        return { proceed: false, reason: `편집기에 아직 저장하지 않은 변경이 있습니다: ${dirty.data.dirty.join(", ")}.` };
      }
      return { proceed: false, reason: `사용자가 편집기에서 고치는 중인 파일이라 에이전트 수정을 취소했습니다: ${dirty.data.dirty.join(", ")}.` };
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };

  /** 모델 서버 장애(PRD 7.7): 확장에 묻고 답할 때까지 작업을 멈춘다. 작업 취소는 요청 취소로 넘긴다 */
  private readonly onModelFailure = async (failure: ModelFailure, signal?: AbortSignal): Promise<boolean> => {
    const source = new CancellationTokenSource();
    const onAbort = (): void => source.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const params: TaskModelPausedParams = failure;
      const answer = TaskModelPausedResultSchema.safeParse(await this.connection.sendRequest(Methods.taskModelPaused, params, source.token));
      return answer.success && answer.data.resume;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };

  /** 처음 외부(상용) 공급자로 보내기 전(5단계 M32): 확장에 묻는다. 답이 없거나 잘못되면 보내지 않는다 */
  private readonly onExternalConsent = async (request: TaskExternalConsentParams, signal?: AbortSignal): Promise<boolean> => {
    const source = new CancellationTokenSource();
    const onAbort = (): void => source.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const answer = TaskExternalConsentResultSchema.safeParse(await this.connection.sendRequest(Methods.taskExternalConsent, request, source.token));
      return answer.success && answer.data.allow;
    } catch {
      return false;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  };

  /** 편집기 언어 기능(4단계 M27): editor/lsp* 요청. 작업 취소는 요청 취소로 넘긴다 */
  private async lspRequest<T>(method: string, params: unknown, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false; error: z.ZodError } }, signal?: AbortSignal): Promise<T> {
    const source = new CancellationTokenSource();
    const onAbort = (): void => source.cancel();
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const parsed = schema.safeParse(await this.connection.sendRequest(method, params, source.token));
      if (!parsed.success) throw new Error(`${method} 응답이 잘못됐습니다: ${describeIssues(parsed.error)}`);
      return parsed.data;
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  private readonly lsp: EditorLsp = {
    diagnostics: (request, signal) => {
      const params: EditorLspDiagnosticsParams = request;
      return this.lspRequest(Methods.editorLspDiagnostics, params, EditorLspDiagnosticsResultSchema, signal);
    },
    definition: (request, signal) => {
      const params: EditorLspPositionParams = request;
      return this.lspRequest(Methods.editorLspDefinition, params, EditorLspLocationsResultSchema, signal);
    },
    references: (request, signal) => {
      const params: EditorLspPositionParams = request;
      return this.lspRequest(Methods.editorLspReferences, params, EditorLspLocationsResultSchema, signal);
    },
  };

  private readonly approve: Approver = async (request, signal): Promise<ApprovalAnswer> => {
    const source = new CancellationTokenSource();
    const onAbort = (): void => source.cancel();
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      const raw: unknown = await this.connection.sendRequest(Methods.approvalRequest, { taskId: this.task?.id ?? "", request }, source.token);
      const parsed = ApprovalResponseSchema.safeParse(raw);
      if (!parsed.success) return { approved: false, feedback: "승인 응답의 모양이 잘못되어 거절로 처리했습니다" };
      return parsed.data.feedback === undefined ? { approved: parsed.data.approved } : { approved: parsed.data.approved, feedback: parsed.data.feedback };
    } catch {
      // 묻기를 거뒀거나(정책 재판정·취소) 화면 연결이 끊겼다 — 어느 쪽이든 실행하지 않는다
      return signal.aborted ? { approved: false } : { approved: false, feedback: "승인 화면과 연결이 끊겨 거절로 처리했습니다" };
    } finally {
      signal.removeEventListener("abort", onAbort);
      source.dispose();
    }
  };

  private async startTask(raw: unknown): Promise<TaskStartResult> {
    const session = this.requireSession();
    const params = parse(TaskStartParamsSchema, raw);
    if (this.task !== undefined || session.running) throw new ResponseError(ErrorCodes.busy, "이미 진행 중인 작업이 있습니다");
    // 화면이 막아도 코어가 다시 본다: 신뢰하지 않은 폴더에서는 자동 모드로 시작하지 않는다
    if (params.mode === "auto" && !allowedModes(session.effective.settings, session.trusted).includes("auto")) {
      throw new ResponseError(ErrorCodes.settings, "이 폴더에서는 자동 모드를 고를 수 없습니다(신뢰하지 않은 폴더이거나 설정이 막았습니다)");
    }
    await this.refreshSecrets();
    // 채팅에서 붙인 맥락(UI 2단계): 코어가 read_file 규칙으로 읽어 지시문 뒤에 붙인다
    const attached = params.context === undefined || params.context.length === 0 ? undefined : await session.attachments(params.context);
    const goal = attached === undefined || attached.text === "" ? params.goal : `${params.goal}\n\n${attached.text}`;
    let taskId = "";
    const emit = (event: TaskEvent): void => {
      const notice: TaskEventParams = { taskId, event };
      void this.connection.sendNotification(Methods.taskEvent, notice);
    };
    const prepared = session.prepare(
      {
        goal,
        ...(params.mode === undefined ? {} : { mode: params.mode }),
        ...(params.model === undefined ? {} : { model: params.model }),
        ...(params.reasoning === undefined ? {} : { reasoning: params.reasoning }),
        ...(params.maxSteps === undefined ? {} : { maxSteps: params.maxSteps }),
        ...(params.verify === undefined ? {} : { verify: params.verify }),
        ...(params.plan === undefined ? {} : { plan: params.plan }),
      },
      emit,
    );
    taskId = prepared.taskId;
    const controller = new AbortController();
    let release: () => void = () => undefined;
    const done = new Promise<void>((resolve) => (release = resolve));
    this.task = { id: taskId, controller, done };
    // 응답(taskId)을 먼저 보내고 작업을 시작한다 — 확장이 모르는 taskId 의 이벤트를 받지 않게
    setImmediate(() => {
      session
        .run(prepared, controller.signal)
        .then(
          (result) => ({ taskId, result }) satisfies TaskFinishedParams,
          (error: unknown) => ({ taskId, error: error instanceof Error ? error.message : String(error) }) satisfies TaskFinishedParams,
        )
        .then(async (finished) => {
          this.task = undefined;
          void this.connection.sendNotification(Methods.taskFinished, finished);
          release();
          // 규칙 후보는 작업이 끝난 뒤(작업 중 모델 호출 순서·프리픽스 캐시를 건드리지 않는다)
          if ("result" in finished && finished.result.status !== "cancelled") await this.proposeRules(session, prepared);
        });
    });
    return { taskId, model: prepared.model.connection.id, mode: prepared.mode };
  }

  /** 지시문에서 규칙 후보를 만들어 task/event(rule_candidates)로 알린다. 실패해도 작업 결과와 무관하다 */
  private async proposeRules(session: ProjectSession, prepared: { taskId: string; goal: string; model: Parameters<ProjectSession["proposeRules"]>[0]["model"] }): Promise<void> {
    const taskId = prepared.taskId;
    const send = (event: TaskEvent): void => void this.connection.sendNotification(Methods.taskEvent, { taskId, event } satisfies TaskEventParams);
    let proposed;
    try {
      proposed = await session.proposeRules(prepared);
    } catch (error) {
      send({ type: "rule_candidates", candidates: [], applied: [], error: error instanceof Error ? error.message : String(error) });
      return;
    }
    if (proposed.modelCalls === 0) return;
    const applied: Extract<TaskEvent, { type: "rule_candidates" }>["applied"] = [];
    const left: RuleCandidate[] = [];
    for (const c of proposed.candidates) {
      // 자동 반영은 사용자 범위 옵션 + 충돌 없는 추가만, 다른 작업이 시작됐으면 하지 않는다
      if (session.effective.settings.agentsMd.autoApplyAdditions && autoApplicable(c) && this.task === undefined) {
        const r = await session.applyRule(c, { auto: true });
        if (r.status === "applied") {
          applied.push({ ...r, candidateId: c.id, rule: c.rule });
          continue;
        }
      }
      left.push(c);
    }
    this.rules = { taskId, candidates: new Map(left.map((c) => [c.id, c])) };
    send({ type: "rule_candidates", candidates: left, applied, ...(proposed.error === undefined ? {} : { error: proposed.error }) });
  }

  private ruleCandidate(taskId: string, candidateId: string): RuleCandidate {
    const c = this.rules?.taskId === taskId ? this.rules.candidates.get(candidateId) : undefined;
    if (c === undefined) throw new ResponseError(ErrorCodes.invalidParams, "없는 규칙 후보입니다(이미 반영했거나 버렸거나 다른 작업의 후보)");
    return c;
  }

  private async rulesApply(raw: unknown): Promise<RulesApplyResult> {
    const session = this.requireSession();
    const params = parse(RulesApplyParamsSchema, raw);
    if (!session.trusted) throw new ResponseError(ErrorCodes.readOnly, "신뢰하지 않은 폴더는 읽기 전용입니다");
    if (this.task !== undefined) throw new ResponseError(ErrorCodes.busy, "작업이 진행 중일 때는 반영할 수 없습니다");
    const c = this.ruleCandidate(params.taskId, params.candidateId);
    const result = await session.applyRule(c, params.toRoot === true ? { toRoot: true } : {});
    if (result.status === "applied" || result.status === "duplicate") this.rules?.candidates.delete(c.id);
    return result;
  }

  private rulesDismiss(raw: unknown): Record<string, never> {
    const params = parse(RulesDismissParamsSchema, raw);
    const c = this.ruleCandidate(params.taskId, params.candidateId);
    this.rules?.candidates.delete(c.id);
    return {};
  }

  private configSet(raw: unknown): ConfigSetResult {
    const session = this.requireSession();
    const params = parse(ConfigSetParamsSchema, raw);
    const deferred = session.select({
      ...(params.mode === undefined ? {} : { mode: params.mode }),
      ...(params.model === undefined ? {} : { model: params.model }),
      ...(params.reasoning === undefined ? {} : { reasoning: params.reasoning }),
    });
    return { selection: session.chosen, deferred };
  }

  private async queueStatus(raw: unknown): Promise<QueueStatusResult> {
    const session = this.requireSession();
    const params = parse(QueueStatusParamsSchema, raw);
    await this.refreshSecrets();
    const { model, provider } = session.provider(params.model);
    try {
      const probe = await probeGateway(
        { baseUrl: model.connection.baseUrl, apiKey: provider.config.apiKey },
        this.options.providerDeps?.fetch === undefined ? {} : { fetch: this.options.providerDeps.fetch },
      );
      switch (probe.kind) {
        case "gateway":
          return { kind: "gateway", status: probe.status, lines: describeQueue(probe.status) };
        case "not_gateway":
          return { kind: "not_gateway", lines: [`게이트웨이가 아닙니다(${model.connection.baseUrl}) — 대기 순번이 없습니다`] };
        case "unauthorized":
          return { kind: "unauthorized", message: probe.message, lines: [`토큰이 거부됐습니다(HTTP ${probe.httpStatus}): ${probe.message}`] };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { kind: "unreachable", message, lines: [message] };
    }
  }

  private async openCheckpoints(): Promise<CheckpointStore> {
    const session = this.requireSession();
    const gitExe = this.options.gitExe ?? findBundledGit();
    if (gitExe === undefined) throw new ResponseError(ErrorCodes.internal, "동봉 MinGit 을 찾지 못했습니다");
    const settings = session.effective.settings;
    const fs = new ProjectFs(session.projectRoot, { files: settings.files });
    return CheckpointStore.open({ fs, gitExe, gitDir: projectDirs(this.dirs, fs.root).checkpoints, maxFileBytes: settings.checkpoint.maxFileBytes });
  }

  private async findCheckpoint(store: CheckpointStore, id: string): Promise<string> {
    try {
      return (await store.get(id)).id;
    } catch {
      throw new ResponseError(ErrorCodes.notFound, `체크포인트를 찾을 수 없습니다: ${id}`);
    }
  }

  private async checkpointList(raw: unknown): Promise<CheckpointListResult> {
    const params = parse(CheckpointListParamsSchema, raw);
    const store = await this.openCheckpoints();
    const list = await store.list(params.limit ?? 50);
    return { checkpoints: list.map((c) => ({ id: c.id, label: c.label, time: c.time.toISOString() })) };
  }

  private async checkpointDiff(raw: unknown): Promise<CheckpointDiffResult> {
    const params = parse(CheckpointDiffParamsSchema, raw);
    const store = await this.openCheckpoints();
    const from = await this.findCheckpoint(store, params.id);
    const to = params.to === undefined ? undefined : await this.findCheckpoint(store, params.to);
    const diff = await store.diff(from, to, { stat: params.stat ?? false });
    return params.numstat === true ? { diff, files: await store.numstat(from, to) } : { diff };
  }

  // ── 설정 화면(M22) ────────────────────────────────────────────────────

  private configDescribe(): ConfigDescribeResult {
    const session = this.requireSession();
    // 확장이 VS Code 설정 API 로 워크스페이스 파일을 막 고쳤을 수 있다 — 감시 주기를 기다리지 않고 다시 읽는다
    session.reload();
    return {
      fields: describeSettings({ effective: session.effective, projectRoot: session.projectRoot, trusted: session.trusted }),
      userFile: settingsFile(this.dirs),
      workspaceFile: workspaceSettingsFile(session.projectRoot),
      trusted: session.trusted,
    };
  }

  private configValidate(raw: unknown): ConfigValidateResult {
    const session = this.requireSession();
    const params = parse(ConfigValidateParamsSchema, raw);
    if (params.scope === "workspace" && !session.trusted) return { ok: false, issues: ["신뢰하지 않은 폴더는 워크스페이스 설정을 쓰지 않습니다"] };
    return validateSetting(params.scope, params.key, params.value, { userFile: settingsFile(this.dirs), projectRoot: session.projectRoot });
  }

  private configUpdate(raw: unknown): ConfigValidateResult {
    this.requireSession();
    const params = parse(ConfigUpdateParamsSchema, raw);
    // 쓴 뒤의 반영은 설정 감시가 config/changed 로 알린다(CLI·다른 창과 같은 경로)
    writeUserSetting(settingsFile(this.dirs), params.key, params.value);
    this.session?.reload();
    return { ok: true, issues: [] };
  }

  /** 모델 연결 등록(5단계 M34) — CLI codeagent model add 와 같은 함수. 반영은 설정 감시·reload 로 */
  private configModelAdd(raw: unknown): ConfigModelAddResult {
    this.requireSession();
    const p = parse(ConfigModelAddParamsSchema, raw);
    const connection = addModelConnection(settingsFile(this.dirs), {
      id: p.id,
      api: p.api,
      baseUrl: p.baseUrl,
      model: p.model,
      ...(p.profile === undefined ? {} : { profile: p.profile }),
      ...(p.label === undefined ? {} : { label: p.label }),
      ...(p.external === undefined ? {} : { external: p.external }),
      ...(p.noKey === true ? { noKey: true } : {}),
      ...(p.cost === undefined ? {} : { cost: { currency: p.cost.currency, inputPer1M: p.cost.inputPer1M, outputPer1M: p.cost.outputPer1M, ...(p.cost.cachedInputPer1M === undefined ? {} : { cachedInputPer1M: p.cost.cachedInputPer1M }) } }),
    });
    this.session?.reload();
    return { id: connection.id, profile: connection.profile, external: connection.external, ...(connection.secret === undefined ? {} : { secret: connection.secret }) };
  }

  private configModelRemove(raw: unknown): ConfigModelRemoveResult {
    this.requireSession();
    const p = parse(ConfigModelRemoveParamsSchema, raw);
    const file = settingsFile(this.dirs);
    const r = removeModelConnection(file, p.id);
    this.session?.reload();
    const secret = r.removed.secret;
    const secretInUse = secret !== undefined && loadSettings(file).settings.models.some((m) => m.secret === secret);
    return { id: r.removed.id, defaultModel: r.defaultModel, ...(secret === undefined ? {} : { secret }), secretInUse };
  }

  private configModelList(): ConfigModelListResult {
    this.requireSession();
    const models = loadSettings(settingsFile(this.dirs)).settings.models.map((m) => ({
      id: m.id,
      model: m.model,
      baseUrl: m.baseUrl,
      api: m.api,
      external: m.external,
      ...(m.label === undefined ? {} : { label: m.label }),
      ...(m.secret === undefined ? {} : { secret: m.secret }),
    }));
    return { models };
  }

  /** 게이트웨이 로그인: 받은 토큰으로 순번 경로를 한 번 불러 본다(저장은 확장의 SecretStorage) */
  private async authCheck(raw: unknown): Promise<AuthCheckResult> {
    const session = this.requireSession();
    const params = parse(AuthCheckParamsSchema, raw);
    const model = resolveModel(session.effective.settings, params.model);
    // 외부(상용) 공급자에는 확인 요청을 보내지 않는다(M34) — 첫 작업에서 확인된다
    if (model.connection.external) return { kind: "not_gateway", lines: ["외부 공급자 키는 저장할 때 확인하지 않습니다 — 첫 작업에서 확인됩니다"] };
    try {
      const probe = await probeGateway(
        { baseUrl: model.connection.baseUrl, apiKey: params.token },
        this.options.providerDeps?.fetch === undefined ? {} : { fetch: this.options.providerDeps.fetch },
      );
      switch (probe.kind) {
        case "gateway":
          return { kind: "gateway", status: probe.status, lines: describeQueue(probe.status) };
        case "not_gateway":
          return { kind: "not_gateway", lines: [`게이트웨이가 아닙니다(${model.connection.baseUrl}) — 토큰을 확인할 수 없습니다`] };
        case "unauthorized":
          return { kind: "unauthorized", message: probe.message, lines: [`토큰이 거부됐습니다(HTTP ${probe.httpStatus}): ${probe.message}`] };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return { kind: "unreachable", message, lines: [message] };
    }
  }

  /** CLI 가 DPAPI 에 넣어 둔 토큰(가져온 뒤에도 파일은 그대로 — CLI 가 계속 쓴다) */
  private secretLegacy(raw: unknown): SecretLegacyResult {
    this.requireSession();
    const params = parse(SecretLegacyParamsSchema, raw);
    const store = new SecretStore(secretsDir(this.dirs));
    const values: Record<string, string | null> = {};
    for (const name of params.names) {
      try {
        values[name] = store.get(name) ?? null;
      } catch {
        values[name] = null;
      }
    }
    return { values };
  }

  private templatesDir(): string {
    return path.join(this.dirs.configDir, "templates");
  }

  private templateList(): TemplateListResult {
    const dir = this.templatesDir();
    return {
      dir,
      patterns: listPatterns(patternsDir(this.dirs.configDir)).map((p) => ({ name: p.name, title: p.title, overridden: p.source === "user" })),
      templates: [ROOT_TEMPLATE, ...TEMPLATE_ORDER].map((name) => {
        const file = path.join(dir, `${name}.md`);
        return { name, file, overridden: existsSync(file) };
      }),
    };
  }

  private templatePrepare(raw: unknown): TemplatePrepareResult {
    const params = parse(TemplatePrepareParamsSchema, raw);
    if (params.kind === "nexacro-pattern") {
      try {
        return preparePattern(params.name, patternsDir(this.dirs.configDir));
      } catch (error) {
        throw new ResponseError(ErrorCodes.invalidParams, error instanceof Error ? error.message : String(error));
      }
    }
    if (![ROOT_TEMPLATE, ...TEMPLATE_ORDER].includes(params.name as (typeof TEMPLATE_ORDER)[number])) {
      throw new ResponseError(ErrorCodes.invalidParams, `없는 템플릿: ${params.name}`);
    }
    const file = path.join(this.templatesDir(), `${params.name}.md`);
    if (existsSync(file)) return { file, created: false };
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, DEFAULT_TEMPLATE, "utf8");
    return { file, created: true };
  }

  /** 이 폴더에 AGENTS.md 초안(2단계 init 과 같은 결과). 파일마다 approval/request(diff 승인)를 거쳐 쓴다 */
  private async agentsMdInit(): Promise<AgentsMdInitResult> {
    const session = this.requireSession();
    if (!session.trusted) throw new ResponseError(ErrorCodes.readOnly, "신뢰하지 않은 폴더는 읽기 전용입니다");
    if (this.task !== undefined) throw new ResponseError(ErrorCodes.busy, "작업이 진행 중일 때는 만들 수 없습니다");
    const settings = session.effective.settings;
    const fs = new ProjectFs(session.projectRoot, { files: settings.files });
    const vcs = openVcs(fs, settings).adapter;
    if (vcs !== undefined) {
      try {
        fs.addSearchExclude(await vcs.ignored());
      } catch {
        // 무시 목록 없이도 초안은 만든다
      }
    }
    const drafts = draftAgentsMd(fs, settings, detectSubprojects(fs, settings).subprojects, { templatesDir: this.templatesDir() });
    const gate = new PolicyGate({ mode: "approve", protectedFiles: ProtectedFiles.fromSettings(settings), approver: this.approve });
    const ctx: ToolContext = { fs, settings };
    const written: string[] = [];
    const skipped: string[] = [];
    for (const d of drafts) {
      const input = { path: d.file, content: d.content };
      const classification = await writeFileTool.classify(input, ctx);
      const auth = await gate.authorize({
        tool: writeFileTool.name,
        input,
        classification,
        preview: () => writeFileTool.preview?.(input, ctx) ?? Promise.resolve(undefined),
        proposal: () => writeFileTool.proposal?.(input, ctx) ?? Promise.resolve(undefined),
      });
      const result = auth.allowed ? await writeFileTool.run(input, ctx) : undefined;
      if (result?.ok === true) written.push(d.file);
      else skipped.push(d.file);
    }
    return { drafts: drafts.length, written, skipped };
  }

  private async checkpointRestore(raw: unknown): Promise<CheckpointRestoreResult> {
    const session = this.requireSession();
    const params = parse(CheckpointRestoreParamsSchema, raw);
    if (!session.trusted) throw new ResponseError(ErrorCodes.readOnly, "신뢰하지 않은 폴더는 읽기 전용입니다");
    if (this.task !== undefined) throw new ResponseError(ErrorCodes.busy, "작업이 진행 중일 때는 되돌릴 수 없습니다");
    const store = await this.openCheckpoints();
    const id = await this.findCheckpoint(store, params.id);
    const result = await store.restore(id);
    return { id, written: result.written, deleted: result.deleted, safety: result.safety.id };
  }

  private async checkpointFile(raw: unknown): Promise<CheckpointFileResult> {
    const params = parse(CheckpointFileParamsSchema, raw);
    if (params.path.includes("..") || params.path.startsWith("/") || /^[a-zA-Z]:/.test(params.path)) {
      throw new ResponseError(ErrorCodes.invalidParams, `프로젝트 안의 상대 경로가 아닙니다: ${params.path}`);
    }
    const store = await this.openCheckpoints();
    const id = await this.findCheckpoint(store, params.id);
    const bytes = await store.file(id, params.path.replaceAll("\\", "/"));
    if (bytes === undefined) return { exists: false, binary: false, text: "", encoding: "utf-8" };
    const decoded = decodeText(bytes);
    return { exists: true, binary: decoded.binary, text: decoded.text, encoding: decoded.encoding };
  }

  private logsDir(): string {
    return projectDirs(this.dirs, this.requireSession().projectRoot).logs;
  }

  private taskHistory(raw: unknown): TaskHistoryResult {
    const params = parse(TaskHistoryParamsSchema, raw);
    return { tasks: listTasks(this.logsDir(), params.limit ?? 30) };
  }

  private async checkpointRestoreFile(raw: unknown): Promise<CheckpointRestoreFileResult> {
    const session = this.requireSession();
    const params = parse(CheckpointRestoreFileParamsSchema, raw);
    if (!session.trusted) throw new ResponseError(ErrorCodes.readOnly, "신뢰하지 않은 폴더는 읽기 전용입니다");
    if (this.task !== undefined) throw new ResponseError(ErrorCodes.busy, "작업이 진행 중일 때는 되돌릴 수 없습니다");
    const rel = params.path.replaceAll("\\", "/");
    if (rel.split("/").includes("..") || rel.startsWith("/") || /^[a-zA-Z]:/.test(rel)) {
      throw new ResponseError(ErrorCodes.invalidParams, `프로젝트 안의 상대 경로가 아닙니다: ${params.path}`);
    }
    const store = await this.openCheckpoints();
    const id = await this.findCheckpoint(store, params.id);
    const result = await store.restoreFile(id, rel);
    return { action: result.action, safety: result.safety.id };
  }

  private async editInline(raw: unknown, signal: AbortSignal): Promise<InlineEditResult> {
    const session = this.requireSession();
    const params = parse(InlineEditParamsSchema, raw);
    if (this.task !== undefined) throw new ResponseError(ErrorCodes.busy, "작업이 진행 중일 때는 인라인 편집을 할 수 없습니다");
    await this.refreshSecrets();
    return session.inlineEdit(
      {
        path: params.path.replaceAll("\\", "/"),
        startLine: params.startLine,
        endLine: params.endLine,
        selected: params.selected,
        before: params.before,
        after: params.after,
        instruction: params.instruction,
        ...(params.languageId === undefined ? {} : { languageId: params.languageId }),
      },
      signal,
    );
  }

  private usageSummary(raw: unknown): UsageSummaryResult {
    const session = this.requireSession();
    const params = parse(UsageSummaryParamsSchema, raw);
    const ledger = session.ledger;
    const s = ledger.summary(params.month);
    const limit = session.effective.settings.commercial.monthlyLimit;
    return { month: s.month, months: ledger.months(), all: s.all, external: s.external, byModel: s.byModel, ...(limit === undefined ? {} : { limit }) };
  }

  private async checkpointCreate(raw: unknown): Promise<CheckpointCreateResult> {
    const session = this.requireSession();
    const params = parse(CheckpointCreateParamsSchema, raw);
    if (!session.trusted) throw new ResponseError(ErrorCodes.readOnly, "신뢰하지 않은 폴더는 읽기 전용입니다");
    const store = await this.openCheckpoints();
    const snap = await store.snapshot(params.label);
    return { id: snap.checkpoint.id, created: snap.created };
  }

  private taskDelete(raw: unknown): TaskDeleteResult {
    const params = parse(TaskDeleteParamsSchema, raw);
    if (this.task?.id === params.taskId) throw new ResponseError(ErrorCodes.busy, "진행 중인 작업의 기록은 지울 수 없습니다");
    return { deleted: deleteTask(this.logsDir(), params.taskId) };
  }

  private taskLog(raw: unknown): TaskLogResult {
    const params = parse(TaskLogParamsSchema, raw);
    const events = readTask(this.logsDir(), params.taskId);
    if (events === undefined) throw new ResponseError(ErrorCodes.notFound, `작업 로그가 없습니다: ${params.taskId}`);
    return { taskId: params.taskId, events };
  }

  private async shutdown(): Promise<null> {
    await this.dispose();
    return null;
  }

  /** 진행 중 작업을 취소하고(프로세스 트리 종료는 코어가 한다) 세션을 닫는다. 여러 번 불러도 된다 */
  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const task = this.task;
    if (task !== undefined) {
      task.controller.abort();
      await Promise.race([task.done, new Promise((resolve) => setTimeout(resolve, SHUTDOWN_WAIT_MS).unref())]);
    }
    this.session?.close();
    this.options.onExit?.();
  }
}
