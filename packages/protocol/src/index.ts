/**
 * 확장 ↔ 코어 규약(PRD 15.1, 3단계 계획 M17). stdio 위 JSON-RPC 2.0(Content-Length 틀, vscode-jsonrpc).
 *
 * 받는 쪽이 이 스키마로 검사한다 — 코어 서버는 확장이 보낸 것을, 확장은 코어가 보낸 것을. 코어가 만드는 값
 * (TaskEvent·ApprovalRequest·TaskResult)은 코어의 타입을 그대로 쓰고, 여기서는 모양의 바깥만 확인한다.
 * 이 패키지는 실행 시 zod 만 쓴다(코어는 타입만 가져온다) — 웹뷰 번들에도 들어갈 수 있다.
 */
import type { ApplyRuleResult, ApprovalRequest, GatewayQueueStatus, Grade, Mode, PolicyAction, ReasoningLevel, SettingField, TaskEvent, TaskResult, TaskSummary } from "@codeagent/core";
import { z } from "zod";

/** 확장이 코어를 import 하지 않고도 쓰도록 코어 타입을 다시 내보낸다(타입만 — 실행 시 코드는 없다) */
export type {
  ApprovalAnswer,
  ApprovalRequest,
  ApplyRuleResult,
  FileProposal,
  GatewayQueueStatus,
  RuleCandidate,
  Grade,
  Mode,
  PolicyAction,
  PolicyEvent,
  ReasoningLevel,
  Subproject,
  TaskEvent,
  TaskResult,
  TaskStatus,
  TaskSummary,
  SettingField,
  SettingScope,
} from "@codeagent/core";

/** 규약 버전. 메시지의 뜻이 바뀌면 올린다(필드 추가처럼 옛 쪽이 무시해도 되는 변경은 그대로) */
export const PROTOCOL_VERSION = 1;

export const Methods = {
  /** 확장 → 코어 요청: 세션 열기. 다른 요청보다 먼저 */
  initialize: "initialize",
  /** 확장 → 코어 요청: 진행 중 작업을 취소하고 세션을 닫는다. 응답 뒤 코어는 끝난다 */
  shutdown: "shutdown",
  /** 확장 → 코어 요청: 작업 시작. 응답은 taskId, 진행은 task/event, 끝은 task/finished */
  taskStart: "task/start",
  /** 확장 → 코어 알림 */
  taskCancel: "task/cancel",
  /** 코어 → 확장 알림: TaskEvent 그대로 */
  taskEvent: "task/event",
  /** 코어 → 확장 알림: 작업 결과(되돌리기 기준 체크포인트·로그 파일) */
  taskFinished: "task/finished",
  /** 코어 → 확장 요청: 승인. 응답(approval/response)이 ApprovalAnswer. 연결이 끊기면 거절로 처리한다 */
  approvalRequest: "approval/request",
  /** 코어 → 확장 알림: 설정 파일을 다시 읽었다(작업이 없어도) */
  configChanged: "config/changed",
  /** 확장 → 코어 요청: 세션에서 모드·모델·추론 강도 고르기(설정 파일은 고치지 않는다) */
  configSet: "config/set",
  /** 확장 → 코어 요청: 게이트웨이 대기 현황 한 번 조회 */
  queueStatus: "queue/status",
  checkpointList: "checkpoint/list",
  checkpointDiff: "checkpoint/diff",
  checkpointRestore: "checkpoint/restore",
  /** 확장 → 코어 요청: 체크포인트에 있던 파일 내용(diff 편집기 왼쪽) */
  checkpointFile: "checkpoint/file",
  /** 확장 → 코어 요청: 지난 작업 목록(작업 로그) */
  taskHistory: "task/history",
  /** 확장 → 코어 요청: 지난 작업 하나의 이벤트 */
  taskLog: "task/log",
  /** 코어 → 확장 요청: 비밀값(SecretStorage). 코어는 값을 디스크에 쓰지 않는다 */
  secretGet: "secret/get",
  /** 코어 → 확장 요청(M23): 저장하지 않은 편집기 변경이 있는 파일 */
  editorDirtyFiles: "editor/dirtyFiles",
  /** 코어 → 확장 요청(M23): 수정 중인 파일을 고치기 전에 묻기 */
  editorConfirmOverwrite: "editor/confirmOverwrite",
  /** 코어 → 확장 요청(PRD 7.7): 모델 서버 장애로 작업을 일시 정지했다 — 다시 시도할지. capabilities.modelPause 일 때만 */
  taskModelPaused: "task/modelPaused",
  /** 코어 → 확장 요청(5단계 M32): 이 프로젝트에서 외부(상용) 공급자로 처음 보내도 되는지. capabilities.externalConsent 일 때만 */
  taskExternalConsent: "task/externalConsent",
  /** 코어 → 확장 요청(4단계 M27): 파일의 진단(오류·경고). capabilities.lsp 일 때만 */
  editorLspDiagnostics: "editor/lspDiagnostics",
  /** 코어 → 확장 요청(M27): 정의 위치 */
  editorLspDefinition: "editor/lspDefinition",
  /** 코어 → 확장 요청(M27): 참조 위치 */
  editorLspReferences: "editor/lspReferences",
  /** 확장 → 코어 요청(M22): 설정 화면의 값 목록(출처·범위별 편집 가능 여부) */
  configDescribe: "config/describe",
  /** 확장 → 코어 요청(M22): 바꾸기 전 검증(규칙은 코어에만 — 확장에 복제하지 않는다) */
  configValidate: "config/validate",
  /** 확장 → 코어 요청(M22): 사용자 설정 파일의 키 하나 쓰기. 워크스페이스 파일은 확장이 VS Code 설정 API 로 쓴다 */
  configUpdate: "config/update",
  /** 확장 → 코어 요청(5단계 M34): 모델 연결 등록(사용자 설정 models[]). 키 값은 확장의 SecretStorage 에 */
  configModelAdd: "config/modelAdd",
  /** 확장 → 코어 요청(M34): 모델 연결 삭제 */
  configModelRemove: "config/modelRemove",
  /** 확장 → 코어 요청(M34): 등록된 모델 연결 전부(허용 정책 전) */
  configModelList: "config/modelList",
  /** 확장 → 코어 요청(M22): 게이트웨이 로그인 전 토큰 확인(저장하지 않는다) */
  authCheck: "auth/check",
  /** 확장 → 코어 요청(M22): CLI 가 DPAPI 에 넣어 둔 토큰(한 번 가져오기용) */
  secretLegacy: "secret/legacy",
  /** 확장 → 코어 요청(M22): AGENTS.md 템플릿 목록 */
  templateList: "template/list",
  /** 확장 → 코어 요청(M22): 사용자 템플릿 파일을 준비(없으면 내장 템플릿으로 만든다) */
  templatePrepare: "template/prepare",
  /** 확장 → 코어 요청(M22): 이 폴더에 AGENTS.md 초안 만들기(파일마다 approval/request) */
  agentsMdInit: "agentsMd/init",
  /** 확장 → 코어 요청(4단계 M30): 규칙 후보 반영(diff 승인을 거친다). toRoot: 루트 AGENTS.md 로 */
  rulesApply: "rules/apply",
  /** 확장 → 코어 요청(4단계 M30): 규칙 후보 버리기 */
  rulesDismiss: "rules/dismiss",
  /** 확장 → 코어 요청(UI 2단계): 파일 하나만 체크포인트 때로 되돌리기 */
  checkpointRestoreFile: "checkpoint/restoreFile",
  /** 확장 → 코어 요청(UI 2단계): 지난 작업 기록(작업 로그) 하나 지우기 */
  taskDelete: "task/delete",
  /** 확장 → 코어 요청(UI 3단계): 인라인 편집 — 고른 줄 + 지시 → 바꿀 줄(모델 한 번, 도구 없음). 요청 취소를 받는다 */
  editInline: "edit/inline",
  /** 확장 → 코어 요청(UI 3단계): 지금 상태로 체크포인트 하나(인라인 편집 반영 전) */
  checkpointCreate: "checkpoint/create",
  /** 확장 → 코어 요청(UI 설정 2단계): 모델 연결 확인(짧은 질문 하나, 코드는 보내지 않는다) */
  modelCheck: "model/check",
  /** 확장 → 코어 요청(UI 설정 2단계): 달별 호출량·비용(사용량 장부) */
  usageSummary: "usage/summary",
  /** 확장 → 코어 요청(UI 설정 3단계): AGENTS.md 계층·크기, 넥사크로 색인 상태 */
  projectStatus: "project/status",
  /** 확장 → 코어 요청(UI 설정 3단계): MCP 서버를 띄워 도구 목록 받기 */
  mcpTest: "mcp/test",
} as const;

/** 응답 오류 코드(JSON-RPC 표준 코드 밖의 것은 1000 번대) */
export const ErrorCodes = {
  invalidParams: -32602,
  /** initialize 전에 다른 요청 */
  notInitialized: -32002,
  /** 규약 버전이 다르다 */
  protocolMismatch: 1001,
  /** 작업이 이미 진행 중(세션에 하나) */
  busy: 1002,
  /** 설정 오류(SettingsError) */
  settings: 1003,
  /** 모델 연결 오류(ModelError) */
  model: 1004,
  /** 없는 작업·체크포인트 */
  notFound: 1005,
  /** 신뢰하지 않은 폴더에서 쓰기(되돌리기 등) */
  readOnly: 1006,
  /** 그 밖의 내부 오류 */
  internal: 1099,
} as const;

const ModeSchema = z.enum(["approve", "auto"]) satisfies z.ZodType<Mode>;
const ReasoningSchema = z.enum(["off", "low", "medium", "high"]) satisfies z.ZodType<ReasoningLevel>;

// ── initialize ─────────────────────────────────────────────────────────

export const InitializeParamsSchema = z.object({
  protocolVersion: z.int(),
  /** 프로젝트 폴더(절대 경로) */
  projectRoot: z.string().min(1),
  /** VS Code Workspace Trust. false 면 읽기 전용(PRD 7.6) */
  trusted: z.boolean(),
  /** 확장이 답할 수 있는 코어 → 확장 요청 */
  capabilities: z
    .object({
      /** secret/get 에 답한다. 없으면 코어가 사용자 데이터 폴더의 보관소(DPAPI)를 쓴다 */
      secrets: z.boolean().optional(),
      /** editor/* 에 답한다(M23) */
      editor: z.boolean().optional(),
      /** editor/lsp* 에 답한다(4단계 M27). 없으면 LSP 도구를 싣지 않는다 */
      lsp: z.boolean().optional(),
      /** task/modelPaused 에 답한다(PRD 7.7). 없으면 모델 서버 장애가 작업 실패로 끝난다 */
      modelPause: z.boolean().optional(),
      /** task/externalConsent 에 답한다(5단계 M32). 없으면 확인받지 않은 외부 모델로 작업을 시작하지 않는다 */
      externalConsent: z.boolean().optional(),
    })
    .default({}),
  /** 화면 이름·버전(로그용) */
  client: z.object({ name: z.string(), version: z.string() }).optional(),
});
export type InitializeParams = z.input<typeof InitializeParamsSchema>;

export interface ModelSummary {
  id: string;
  label?: string;
  model: string;
  profile: string;
  external: boolean;
  /** 프로필이 지원하는 추론 강도와 기본값 */
  reasoningLevels: ReasoningLevel[];
  defaultReasoning?: ReasoningLevel;
  /** 비밀값 이름(값이 아니다) */
  secret?: string;
  /** 프로필의 작업 컨텍스트 예산(토큰) — 채팅 입력 툴바의 사용량 게이지 */
  contextBudget?: number;
}

/** 화면이 그릴 유효 설정 요약(값 전체가 아니다) */
export interface SettingsSummary {
  models: ModelSummary[];
  defaultModel: string;
  defaultMode: Mode;
  /** 고를 수 있는 모드(신뢰·policy.allowAuto 반영, M21). 화면은 이것만 보이고 코어가 다시 확인한다 */
  allowedModes: Mode[];
  /** 등급 × 모드 → 동작(PRD 15.3 표, 코어의 POLICY_TABLE) — 화면은 읽기 전용으로 보인다 */
  policy?: Record<Grade, Record<Mode, PolicyAction>>;
  workspace?: {
    file: string;
    present: boolean;
    skipped: boolean;
    applied: string[];
    rejected: Array<{ key: string; reason: string }>;
    error?: string;
  };
}

export interface SessionSelection {
  mode?: Mode;
  model?: string;
  reasoning?: ReasoningLevel;
}

export interface InitializeResult {
  protocolVersion: number;
  coreVersion: string;
  /** 실제 경로로 푼 프로젝트 폴더 */
  projectRoot: string;
  trusted: boolean;
  settings: SettingsSummary;
  selection: SessionSelection;
}

// ── 작업 ───────────────────────────────────────────────────────────────

/** 채팅에서 붙인 맥락(UI 2단계). 코어가 read_file 규칙으로 다시 걸러 읽는다 — 내용은 보내지 않고 위치만 */
export const AttachmentSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), path: z.string().min(1) }),
  z.object({ kind: z.literal("selection"), path: z.string().min(1), startLine: z.int().positive(), endLine: z.int().positive() }),
  z.object({
    kind: z.literal("diagnostics"),
    items: z.array(z.object({ path: z.string().min(1), line: z.int().positive(), severity: z.string(), message: z.string() })).max(200),
  }),
  z.object({ kind: z.literal("diff"), paths: z.array(z.string().min(1)).optional() }),
]);
export type AttachmentParam = z.input<typeof AttachmentSchema>;

export const TaskStartParamsSchema = z.object({
  goal: z.string().trim().min(1),
  context: z.array(AttachmentSchema).max(30).optional(),
  mode: ModeSchema.optional(),
  model: z.string().min(1).optional(),
  reasoning: ReasoningSchema.optional(),
  maxSteps: z.int().positive().optional(),
  verify: z.boolean().optional(),
  plan: z.boolean().optional(),
});
export type TaskStartParams = z.input<typeof TaskStartParamsSchema>;
export interface TaskStartResult {
  taskId: string;
  /** 실제로 쓴 모델·모드 */
  model: string;
  mode: Mode;
}

export const TaskCancelParamsSchema = z.object({ taskId: z.string().min(1) });
export type TaskCancelParams = z.input<typeof TaskCancelParamsSchema>;

export interface TaskEventParams {
  taskId: string;
  event: TaskEvent;
}
/** 확장이 받을 때: 바깥 모양만 본다(이벤트 종류마다의 모양은 코어 타입이 정한다) */
export const TaskEventParamsSchema = z.object({
  taskId: z.string(),
  event: z.looseObject({ type: z.string() }),
});

export interface TaskFinishedParams {
  taskId: string;
  /** 작업이 끝까지 돌았으면 결과, 예외로 멈췄으면 error */
  result?: TaskResult;
  error?: string;
}
export const TaskFinishedParamsSchema = z.object({
  taskId: z.string(),
  result: z.looseObject({ taskId: z.string(), status: z.string() }).optional(),
  error: z.string().optional(),
});

// ── 승인 ───────────────────────────────────────────────────────────────

export interface ApprovalRequestParams {
  taskId: string;
  request: ApprovalRequest;
}
export const ApprovalRequestParamsSchema = z.object({
  taskId: z.string(),
  request: z.looseObject({ id: z.string(), tool: z.string(), grade: z.string(), mode: ModeSchema }),
});
/** approval/response: 승인 요청의 응답 */
export const ApprovalResponseSchema = z.object({
  approved: z.boolean(),
  /** 거절 이유(모델에게 전달) */
  feedback: z.string().optional(),
});
export type ApprovalResponse = z.input<typeof ApprovalResponseSchema>;

// ── 설정 ───────────────────────────────────────────────────────────────

export interface ConfigChangedParams {
  settings: SettingsSummary;
  selection: SessionSelection;
  applied: string[];
  rejected: string[];
  /** 파일을 읽지 못해 직전 설정을 유지했다 */
  error?: string;
}

export const ConfigSetParamsSchema = z
  .object({ mode: ModeSchema.optional(), model: z.string().min(1).optional(), reasoning: ReasoningSchema.optional() })
  .refine((v) => v.mode !== undefined || v.model !== undefined || v.reasoning !== undefined, { message: "바꿀 값이 없습니다" });
export type ConfigSetParams = z.input<typeof ConfigSetParamsSchema>;
export interface ConfigSetResult {
  selection: SessionSelection;
  /** 진행 중 작업에 바로 반영하지 못하고 다음 작업으로 미룬 항목(모드는 다음 도구 호출부터 바로 반영) */
  deferred: Array<"model" | "reasoning">;
}

// ── 대기 순번 ──────────────────────────────────────────────────────────

export const QueueStatusParamsSchema = z.object({ model: z.string().min(1).optional() }).default({});
export type QueueStatusParams = z.input<typeof QueueStatusParamsSchema>;
export type QueueStatusResult =
  | { kind: "gateway"; status: GatewayQueueStatus; lines: string[] }
  /** Ollama·vLLM 직접 접속(순번 없음) */
  | { kind: "not_gateway"; lines: string[] }
  | { kind: "unauthorized"; message: string; lines: string[] }
  | { kind: "unreachable"; message: string; lines: string[] };

// ── 체크포인트 ─────────────────────────────────────────────────────────

export const CheckpointListParamsSchema = z.object({ limit: z.int().positive().max(500).optional() }).default({});
export type CheckpointListParams = z.input<typeof CheckpointListParamsSchema>;
export interface CheckpointInfo {
  id: string;
  label: string;
  /** ISO 시각 */
  time: string;
}
export interface CheckpointListResult {
  checkpoints: CheckpointInfo[];
}

export const CheckpointDiffParamsSchema = z.object({
  id: z.string().min(4),
  /** 없으면 지금 작업 폴더와 비교 */
  to: z.string().min(4).optional(),
  stat: z.boolean().optional(),
  /** 파일마다 더한·뺀 줄 수(files)도 돌려준다(UI 2단계) */
  numstat: z.boolean().optional(),
});
export type CheckpointDiffParams = z.input<typeof CheckpointDiffParamsSchema>;
export interface CheckpointDiffResult {
  diff: string;
  files?: Array<{ path: string; added: number; removed: number; binary: boolean }>;
}

export const CheckpointRestoreFileParamsSchema = z.object({ id: z.string().min(4), path: z.string().min(1) });
export type CheckpointRestoreFileParams = z.input<typeof CheckpointRestoreFileParamsSchema>;
export interface CheckpointRestoreFileResult {
  /** written: 그때 내용으로 씀, deleted: 그때 없던 파일이라 지움, kept: 고정 전 체크포인트라 그대로 둠 */
  action: "written" | "deleted" | "kept";
  safety: string;
}

/** 확인은 화면이 먼저 받는다(확인 창) */
export const CheckpointRestoreParamsSchema = z.object({ id: z.string().min(4) });
export type CheckpointRestoreParams = z.input<typeof CheckpointRestoreParamsSchema>;
export interface CheckpointRestoreResult {
  id: string;
  written: number;
  deleted: string[];
  /** 되돌리기 전 상태를 남긴 체크포인트 */
  safety: string;
}

export const CheckpointFileParamsSchema = z.object({
  id: z.string().min(4),
  /** 프로젝트 기준 상대 경로('/' 구분) */
  path: z.string().min(1),
});
export type CheckpointFileParams = z.input<typeof CheckpointFileParamsSchema>;
export interface CheckpointFileResult {
  /** 체크포인트에 없던 파일(새로 만든 파일)이면 false */
  exists: boolean;
  binary: boolean;
  /** 원래 인코딩에서 풀어 낸 글(줄바꿈은 LF) */
  text: string;
  encoding: string;
}

// ── 지난 작업 ──────────────────────────────────────────────────────────

export const TaskHistoryParamsSchema = z.object({ limit: z.int().positive().max(200).optional() }).default({});
export type TaskHistoryParams = z.input<typeof TaskHistoryParamsSchema>;
export interface TaskHistoryResult {
  tasks: TaskSummary[];
}
export const TaskLogParamsSchema = z.object({ taskId: z.string().min(1) });
export const InlineEditParamsSchema = z.object({
  path: z.string().min(1),
  startLine: z.int().positive(),
  endLine: z.int().positive(),
  selected: z.string(),
  before: z.string(),
  after: z.string(),
  instruction: z.string().trim().min(1).max(4000),
  languageId: z.string().max(64).optional(),
});
export type InlineEditParams = z.input<typeof InlineEditParamsSchema>;
export interface InlineEditResult {
  replacement: string;
  model: string;
  promptTokens?: number;
  completionTokens?: number;
}

export const ModelCheckParamsSchema = z.object({ id: z.string().min(1) });
export type ModelCheckParams = z.input<typeof ModelCheckParamsSchema>;
export interface ModelCheckResult {
  ok: boolean;
  model: string;
  /** 걸린 시간(ms) */
  ms: number;
  /** 답 앞부분 */
  reply?: string;
  error?: string;
}

export const UsageSummaryParamsSchema = z.object({ month: z.string().regex(/^\d{4}-\d{2}$/).optional() });
export type UsageSummaryParams = z.input<typeof UsageSummaryParamsSchema>;
export interface UsageTotalsView {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  costs: Record<string, number>;
}
export interface UsageSummaryResult {
  month: string;
  /** 장부가 있는 달(오래된 것부터) */
  months: string[];
  all: UsageTotalsView;
  external: UsageTotalsView;
  byModel: Record<string, UsageTotalsView>;
  limit?: { currency: string; amount: number };
}

export interface ProjectStatusResult {
  agentsMd: {
    files: Array<{ dir: string; file: string; languages: string[]; exists: boolean; ignored: boolean; chars: number }>;
    fileLimit: number;
    totalLimit: number;
    total: number;
  };
  nexacro: { project: boolean; indexed: boolean; createdAt?: string; files?: number; roots?: string[] };
}
export interface McpTestResult {
  servers: Array<{ id: string; disabled: boolean; tools: string[]; notices: string[] }>;
}

export const CheckpointCreateParamsSchema = z.object({ label: z.string().trim().min(1).max(200) });
export type CheckpointCreateParams = z.input<typeof CheckpointCreateParamsSchema>;
export interface CheckpointCreateResult {
  id: string;
  /** false: 바뀐 것이 없어 직전 체크포인트를 그대로 쓴다 */
  created: boolean;
}

export const TaskDeleteParamsSchema = z.object({ taskId: z.string().min(1) });
export type TaskDeleteParams = z.input<typeof TaskDeleteParamsSchema>;
export interface TaskDeleteResult {
  deleted: boolean;
}
export type TaskLogParams = z.input<typeof TaskLogParamsSchema>;
export interface TaskLogResult {
  taskId: string;
  events: TaskEvent[];
}

// ── 설정 화면(M22) ─────────────────────────────────────────────────────

const ScopeSchema = z.enum(["user", "workspace"]);
export interface ConfigDescribeResult {
  fields: SettingField[];
  userFile: string;
  workspaceFile: string;
  /** 신뢰하지 않은 폴더면 워크스페이스 범위를 쓰지 않는다 */
  trusted: boolean;
}
export const ConfigValidateParamsSchema = z.object({
  scope: ScopeSchema,
  key: z.string().min(1),
  /** 없으면 그 범위에서 키를 지운다 */
  value: z.unknown().optional(),
});
export type ConfigValidateParams = z.input<typeof ConfigValidateParamsSchema>;
export interface ConfigValidateResult {
  ok: boolean;
  issues: string[];
}
export const ConfigUpdateParamsSchema = z.object({ scope: z.literal("user"), key: z.string().min(1), value: z.unknown().optional() });
export type ConfigUpdateParams = z.input<typeof ConfigUpdateParamsSchema>;

/** 모델 연결 등록(5단계 M34) — 공급자는 바뀔 수 있다: API 형식만 맞으면 등록해 쓴다 */
export const ConfigModelAddParamsSchema = z.object({
  id: z.string().min(1),
  api: z.enum(["openai", "anthropic"]),
  baseUrl: z.string().min(1),
  model: z.string().min(1),
  profile: z.string().min(1).optional(),
  label: z.string().min(1).optional(),
  /** 기본 true(상용 공급자) */
  external: z.boolean().optional(),
  /** 키가 필요 없는 서버 */
  noKey: z.boolean().optional(),
  /** 1M 토큰당 단가(5단계 M35). 검증은 코어 설정 스키마 */
  cost: z.object({ currency: z.string(), inputPer1M: z.number(), outputPer1M: z.number(), cachedInputPer1M: z.number().optional() }).optional(),
});
export type ConfigModelAddParams = z.input<typeof ConfigModelAddParamsSchema>;
export interface ConfigModelAddResult {
  id: string;
  profile: string;
  external: boolean;
  /** 키를 넣을 보관소 이름(없으면 키 없음) */
  secret?: string;
}
export const ConfigModelRemoveParamsSchema = z.object({ id: z.string().min(1) });
export type ConfigModelRemoveParams = z.input<typeof ConfigModelRemoveParamsSchema>;
export interface ConfigModelRemoveResult {
  id: string;
  defaultModel: string;
  /** 지운 연결이 쓰던 보관소 이름 — 다른 연결이 쓰지 않으면 확장이 SecretStorage 에서 지운다 */
  secret?: string;
  secretInUse: boolean;
}
/** 설정에 등록된 모든 모델 연결(허용 정책으로 걸러지기 전, 사용자 범위) — 모델 삭제·로그인 목록용 */
export interface ConfigModelListResult {
  models: Array<{ id: string; label?: string; model: string; baseUrl: string; api: string; external: boolean; secret?: string }>;
}

export const AuthCheckParamsSchema = z.object({ model: z.string().min(1), token: z.string().min(1) });
export type AuthCheckParams = z.input<typeof AuthCheckParamsSchema>;
export type AuthCheckResult = QueueStatusResult;

export const SecretLegacyParamsSchema = z.object({ names: z.array(z.string().min(1)) });
export type SecretLegacyParams = z.input<typeof SecretLegacyParamsSchema>;
export interface SecretLegacyResult {
  values: Record<string, string | null>;
}

export interface TemplateInfo {
  name: string;
  /** 사용자 템플릿 파일 */
  file: string;
  /** 사용자 템플릿이 있다(없으면 내장 템플릿을 쓴다) */
  overridden: boolean;
}
export interface PatternInfoRow {
  name: string;
  title: string;
  /** 사용자 패턴 파일이 있다(없으면 내장) */
  overridden: boolean;
}
export interface TemplateListResult {
  dir: string;
  templates: TemplateInfo[];
  /** 넥사크로 패턴 템플릿(4단계 M29) — <설정 폴더>
exacro-patterns */
  patterns?: PatternInfoRow[];
}
/** kind 를 빼면 AGENTS.md 템플릿, "nexacro-pattern" 이면 넥사크로 패턴(M29) */
export const TemplatePrepareParamsSchema = z.object({ name: z.string().min(1), kind: z.enum(["agents-md", "nexacro-pattern"]).optional() });
export type TemplatePrepareParams = z.input<typeof TemplatePrepareParamsSchema>;
export interface TemplatePrepareResult {
  file: string;
  created: boolean;
}
export const RulesApplyParamsSchema = z.object({ taskId: z.string().min(1), candidateId: z.string().min(1), toRoot: z.boolean().optional() });
export type RulesApplyParams = z.input<typeof RulesApplyParamsSchema>;
export type RulesApplyResult = ApplyRuleResult;
export const RulesDismissParamsSchema = z.object({ taskId: z.string().min(1), candidateId: z.string().min(1) });
export type RulesDismissParams = z.input<typeof RulesDismissParamsSchema>;

export interface AgentsMdInitResult {
  /** 초안 수(AGENTS.md 가 없는 루트·서브 프로젝트) */
  drafts: number;
  written: string[];
  skipped: string[];
}

// ── 코어 → 확장: 비밀값·편집기 ─────────────────────────────────────────

export interface SecretGetParams {
  names: string[];
}
export const SecretGetResultSchema = z.object({
  /** 이름 → 값. 없으면 null */
  values: z.record(z.string(), z.string().nullable()),
});
export type SecretGetResult = z.input<typeof SecretGetResultSchema>;

export interface EditorDirtyFilesParams {
  /** 프로젝트 기준 상대 경로('/' 구분) */
  paths: string[];
}
export const EditorDirtyFilesResultSchema = z.object({ dirty: z.array(z.string()) });
export type EditorDirtyFilesResult = z.input<typeof EditorDirtyFilesResultSchema>;

export interface EditorConfirmOverwriteParams {
  taskId: string;
  paths: string[];
}
export const EditorConfirmOverwriteResultSchema = z.object({ choice: z.enum(["saved", "cancel"]) });
export type EditorConfirmOverwriteResult = z.input<typeof EditorConfirmOverwriteResultSchema>;

/** task/modelPaused(PRD 7.7): 재시도까지 실패한 모델 호출. 답할 때까지 작업은 멈춰 있다 */
export interface TaskModelPausedParams {
  taskId: string;
  /** network · timeout · stream_interrupted · http */
  code: string;
  message: string;
  /** 같은 호출에서 몇 번째 정지인지(1부터) */
  pause: number;
}
export const TaskModelPausedResultSchema = z.object({ resume: z.boolean() });
export type TaskModelPausedResult = z.input<typeof TaskModelPausedResultSchema>;

/** task/externalConsent(5단계 M32): 처음 외부로 보내기 전 확인. 답은 사용자 데이터 폴더에 남아 다시 묻지 않는다 */
export interface TaskExternalConsentParams {
  projectRoot: string;
  modelId: string;
  model: string;
  /** 공급자 주소(origin) */
  provider: string;
  /** 외부 전송 비밀값 필터가 켜져 있는지 */
  redaction: boolean;
}
export const TaskExternalConsentResultSchema = z.object({ allow: z.boolean() });
export type TaskExternalConsentResult = z.input<typeof TaskExternalConsentResultSchema>;

/**
 * LSP(4단계 M27). 경로는 프로젝트 기준 상대 경로('/' 구분), 줄·열은 1부터(열은 UTF-16 단위 — VS Code 와 같다).
 * 확장은 프로젝트 밖 위치를 경로로 보내지 않고 개수(outside)만 센다.
 */
export interface EditorLspDiagnosticsParams {
  paths: string[];
  /** 진단 이벤트를 기다리는 상한 */
  waitMs: number;
  /** 방금 바뀐 파일: 편집기 문서가 디스크 내용과 같아진 뒤 새 진단을 기다린다 */
  fresh: boolean;
}
export const LspDiagnosticSchema = z.object({
  severity: z.enum(["error", "warning", "info", "hint"]),
  line: z.int().min(1),
  column: z.int().min(1),
  message: z.string(),
  source: z.string().optional(),
  code: z.string().optional(),
});
export const EditorLspDiagnosticsResultSchema = z.object({
  files: z.array(
    z.object({
      path: z.string(),
      /** ok: 진단을 받았다 · quiet: 기다리는 동안 진단 변경이 없었다(오류가 없거나 언어 서버가 보지 않는다) ·
       *  no_language: 언어 기능이 없는 형식 · missing: 파일이 없다 */
      status: z.enum(["ok", "quiet", "no_language", "missing"]),
      languageId: z.string().optional(),
      /** 편집기 탭에 열려 있는가(TypeScript 처럼 탭에 열린 파일만 진단하는 언어 서버가 있다) */
      inTab: z.boolean().optional(),
      diagnostics: z.array(LspDiagnosticSchema),
    }),
  ),
});
export type EditorLspDiagnosticsResult = z.input<typeof EditorLspDiagnosticsResultSchema>;

export interface EditorLspPositionParams {
  path: string;
  line: number;
  column: number;
  /** 언어 서버가 막 뜨는 중이면 기다리는 상한 */
  waitMs: number;
}
export const EditorLspLocationsResultSchema = z.object({
  status: z.enum(["ok", "no_language", "missing"]),
  locations: z.array(z.object({ path: z.string(), line: z.int().min(1), column: z.int().min(1), preview: z.string().optional() })),
  /** 프로젝트 밖 위치 수(경로는 보내지 않는다) */
  outside: z.int().min(0),
});
export type EditorLspLocationsResult = z.input<typeof EditorLspLocationsResultSchema>;

/** 스키마 검사 실패를 사람이 읽을 한 줄로 */
export function describeIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.length === 0 ? "(값)" : i.path.join(".")}: ${i.message}`).join("; ");
}
