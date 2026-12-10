/**
 * 채팅 웹뷰 ↔ 확장 메시지(postMessage). 웹뷰는 그리기와 입력만 하고, 모든 동작은 확장이 한다.
 */
import type { Mode, ReasoningLevel } from "@codeagent/protocol";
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
};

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
  | { type: "copy"; text: string };

/** 확장 → 웹뷰 한 번짜리 알림(상태와 별개) */
export type ToWebviewCommand = { type: "focusInput" };

export function isFromWebview(value: unknown): value is FromWebview {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}
