/**
 * 채팅 웹뷰 ↔ 확장 메시지(postMessage). 웹뷰는 그리기와 입력만 하고, 모든 동작은 확장이 한다.
 */
import type { Grade, Mode, PolicyAction, ReasoningLevel } from "@codeagent/protocol";
import type { ChatSnapshot } from "./chat-state.js";

export interface FolderInfo {
  key: string;
  name: string;
}

/** 확장 → 웹뷰 */
export type ToWebview = {
  type: "state";
  folders: FolderInfo[];
  folder?: string;
  trusted: boolean;
  /** 코어 상태 */
  core: "stopped" | "starting" | "ready" | "error";
  coreError?: string;
  /** 상태바와 같은 세션 선택(표시용) */
  selection?: { mode?: Mode; model?: string; reasoning?: ReasoningLevel };
  chat: ChatSnapshot;
  /** 입력 툴바의 고르기(UI 2단계) — 상태바와 같은 목록 */
  picker?: { modes: Choice<Mode>[]; models: Choice<string>[]; reasoning: Choice<ReasoningLevel>[] };
  /** 지금 모델 프로필의 작업 컨텍스트 예산(토큰) */
  contextBudget?: number;
  /** 등급 × 모드 → 동작(코어의 표, 읽기 전용) */
  policy?: Record<Grade, Record<Mode, PolicyAction>>;
  /** 화면 표시(설정 화면 고급 탭 — 확장의 globalState, VS Code 설정이 아니다) */
  display?: DisplayPrefs;
};

export interface DisplayPrefs {
  fontSize: "small" | "normal" | "large";
  /** 코드 블록 줄 바꿈 */
  wrapCode: boolean;
  /** 모델 추론을 펼쳐 둔다 */
  reasoningOpen: boolean;
}

export const DEFAULT_DISPLAY: DisplayPrefs = { fontSize: "normal", wrapCode: false, reasoningOpen: false };

/** globalState 에서 읽은 값 → 모양을 맞춘다(모르는 값은 기본) */
export function normalizeDisplay(raw: unknown): DisplayPrefs {
  const r = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  const size = r["fontSize"];
  return {
    fontSize: size === "small" || size === "large" ? size : "normal",
    wrapCode: r["wrapCode"] === true,
    reasoningOpen: r["reasoningOpen"] === true,
  };
}

export interface Choice<T> {
  value: T;
  label: string;
  picked: boolean;
  detail?: string;
}

/** 웹뷰 → 확장 */
export type FromWebview =
  | { type: "ready" }
  | { type: "start"; goal: string }
  | { type: "cancel" }
  | { type: "approve"; id: string }
  | { type: "reject"; id: string; feedback: string }
  | { type: "openApproval"; id: string }
  | { type: "openDiff"; path: string; checkpoint: string }
  | { type: "restore"; checkpoint: string }
  | { type: "history" }
  | { type: "openTask"; taskId: string }
  | { type: "clear" }
  /** 규칙 후보(M30): 반영(diff 승인을 거친다)·루트로 반영·버리기 */
  | { type: "ruleApply"; entry: string; candidate: string; toRoot?: boolean }
  | { type: "ruleDismiss"; entry: string; candidate: string }
  | { type: "selectFolder"; key: string }
  | { type: "showLog" }
  /** 코드 블록 복사(웹뷰의 클립보드 대신 VS Code 클립보드) */
  | { type: "copy"; text: string }
  /** 입력 툴바에서 모드·모델·추론 강도 고르기(이 창에서만 — 상태바와 같다) */
  | { type: "select"; mode?: Mode; model?: string; reasoning?: ReasoningLevel }
  /** 맥락 붙이기(@ 또는 단추) — 확장이 고르기 창을 띄운다 */
  | { type: "addContext" }
  | { type: "removeContext"; id: string }
  /** 요약의 "이 파일만 되돌리기" */
  | { type: "restoreFile"; entry: string; checkpoint: string; path: string }
  /** 지난 작업 기록 지우기 */
  | { type: "deleteTask"; taskId: string }
  | { type: "openSettings" }
  | { type: "closeHistory" };

/** 확장 → 웹뷰 한 번짜리 알림(상태와 별개) */
export type ToWebviewCommand = { type: "focusInput" };

export function isFromWebview(value: unknown): value is FromWebview {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}
