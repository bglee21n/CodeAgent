/**
 * 확장 ↔ 코어 규약(PRD 15.1, 3단계 계획 M17). stdio 위 JSON-RPC 2.0(Content-Length 틀, vscode-jsonrpc).
 *
 * 받는 쪽이 이 스키마로 검사한다 — 코어 서버는 확장이 보낸 것을, 확장은 코어가 보낸 것을. 코어가 만드는 값
 * (TaskEvent·ApprovalRequest·TaskResult)은 코어의 타입을 그대로 쓰고, 여기서는 모양의 바깥만 확인한다.
 * 이 패키지는 실행 시 zod 만 쓴다(코어는 타입만 가져온다) — 웹뷰 번들에도 들어갈 수 있다.
 */
import type { ApprovalRequest, GatewayQueueStatus, Mode, ReasoningLevel, TaskEvent, TaskResult, TaskSummary } from "@codeagent/core";
import { z } from "zod";

/** 확장이 코어를 import 하지 않고도 쓰도록 코어 타입을 다시 내보낸다(타입만 — 실행 시 코드는 없다) */
export type {
  ApprovalAnswer,
  ApprovalRequest,
  FileProposal,
  GatewayQueueStatus,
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
}

/** 화면이 그릴 유효 설정 요약(값 전체가 아니다) */
export interface SettingsSummary {
  models: ModelSummary[];
  defaultModel: string;
  defaultMode: Mode;
  /** 고를 수 있는 모드(신뢰·policy.allowAuto 반영, M21). 화면은 이것만 보이고 코어가 다시 확인한다 */
  allowedModes: Mode[];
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

export const TaskStartParamsSchema = z.object({
  goal: z.string().trim().min(1),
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
});
export type CheckpointDiffParams = z.input<typeof CheckpointDiffParamsSchema>;
export interface CheckpointDiffResult {
  diff: string;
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
export type TaskLogParams = z.input<typeof TaskLogParamsSchema>;
export interface TaskLogResult {
  taskId: string;
  events: TaskEvent[];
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

/** 스키마 검사 실패를 사람이 읽을 한 줄로 */
export function describeIssues(error: z.ZodError): string {
  return error.issues.map((i) => `${i.path.length === 0 ? "(값)" : i.path.join(".")}: ${i.message}`).join("; ");
}
