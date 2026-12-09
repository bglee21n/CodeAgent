import type { Classification, Grade } from "./grades.js";
import type { ProtectedFiles } from "./protected.js";
import { actionFor, AUTO_MODE_NOTICE, type Mode, type PolicyAction } from "./table.js";

/**
 * 정책 관문(PRD 7.4·15.3). 도구 호출마다 판정(등급) → 보호 파일 반영 → 표의 동작을 정하고,
 * ask 면 승인을 받는다. 모드·보호 파일 목록이 바뀌면 다음 호출부터 적용하고, 승인 대기 중인 호출은
 * 새 정책으로 다시 판정한다(더 이상 ask 가 아니면 승인 없이 진행).
 */

export interface ApprovalRequest {
  id: string;
  tool: string;
  input: unknown;
  grade: Grade;
  reason?: string;
  paths?: string[];
  /** 파일 도구의 diff 등 */
  preview?: string;
  /**
   * 파일 도구의 바뀌기 전·후 전체 내용(확장의 diff 편집기, 3단계 M20). 승인자에게만 가고
   * approval_request 이벤트·작업 로그에는 싣지 않는다(파일 전체가 로그에 쌓이지 않게).
   */
  proposal?: FileProposal;
  mode: Mode;
}

/** 파일 수정 제안: 코어가 인코딩을 풀어 LF 로 맞춘 글(확장은 받은 글만 보여 준다) */
export interface FileProposal {
  /** 프로젝트 기준 상대 경로(/ 구분) */
  path: string;
  /** 지금 내용(새 파일이면 "") */
  before: string;
  /** 승인하면 쓰일 내용 */
  after: string;
  created: boolean;
}

export interface ApprovalAnswer {
  approved: boolean;
  /** 거절 이유(모델에게 전달) */
  feedback?: string;
}

/** 사용자에게 묻는 쪽(CLI 프롬프트, 확장의 승인 화면). signal 이 끊기면 묻기를 거둔다. */
export type Approver = (request: ApprovalRequest, signal: AbortSignal) => Promise<ApprovalAnswer>;

export type PolicyEvent =
  | { type: "approval_request"; request: ApprovalRequest }
  | { type: "approval_resolved"; id: string; approved: boolean; by: "user" | "policy" | "cancel"; feedback?: string }
  | { type: "mode_changed"; mode: Mode }
  | { type: "read_only_changed"; readOnly: boolean }
  | { type: "notice"; kind: "auto_mode"; message: string };

export interface Decision {
  action: PolicyAction;
  /** 보호 파일을 반영한 판정 */
  classification: Classification;
}

export type Authorization =
  | { allowed: true; action: PolicyAction; by: "policy" | "user"; classification: Classification }
  | { allowed: false; by: "user" | "cancel" | "policy"; feedback?: string; classification: Classification };

export interface ToolCallForPolicy {
  tool: string;
  input: unknown;
  classification: Classification;
  /** ask 일 때만 부른다 */
  preview?: () => Promise<string | undefined>;
  /** ask 일 때만 부른다(파일 도구) */
  proposal?: () => Promise<FileProposal | undefined>;
}

interface Pending {
  raw: Classification;
  controller: AbortController;
  settle: (result: Authorization) => void;
  id: string;
}

export interface PolicyGateOptions {
  mode: Mode;
  protectedFiles: ProtectedFiles;
  approver: Approver;
  /** 읽기 전용(신뢰하지 않은 폴더): read 가 아닌 호출은 묻지 않고 거부한다(PRD 7.6) */
  readOnly?: boolean;
  onEvent?: (event: PolicyEvent) => void;
  /** 승인 요청 id 접두어(기본 "a"). 작업 밖 관문(규칙 반영 등)이 작업의 id 와 겹치지 않게 */
  idPrefix?: string;
}

export const READ_ONLY_FEEDBACK =
  "이 폴더는 신뢰하지 않은 폴더라 읽기 전용입니다. 파일을 바꾸거나 명령을 실행할 수 없습니다. 읽기만으로 할 수 있는 일을 하고, 나머지는 사용자에게 알려라.";

export class PolicyGate {
  private currentMode: Mode;
  private readOnlyMode: boolean;
  private protectedFiles: ProtectedFiles;
  private readonly approver: Approver;
  private readonly emit: (event: PolicyEvent) => void;
  private readonly pending = new Set<Pending>();
  private nextId = 1;
  private readonly idPrefix: string;
  private autoNoticeShown = false;

  constructor(options: PolicyGateOptions) {
    this.currentMode = options.mode;
    this.readOnlyMode = options.readOnly ?? false;
    this.protectedFiles = options.protectedFiles;
    this.approver = options.approver;
    this.idPrefix = options.idPrefix ?? "a";
    this.emit = options.onEvent ?? (() => undefined);
    if (this.currentMode === "auto") this.noticeAuto();
  }

  get mode(): Mode {
    return this.currentMode;
  }

  get readOnly(): boolean {
    return this.readOnlyMode;
  }

  setReadOnly(readOnly: boolean): void {
    if (readOnly === this.readOnlyMode) return;
    this.readOnlyMode = readOnly;
    this.emit({ type: "read_only_changed", readOnly });
    this.reevaluate();
  }

  decide(classification: Classification): Decision {
    const effective = this.protectedFiles.apply(classification);
    const action = effective.alwaysAsk === true ? "ask" : actionFor(effective.grade, this.currentMode);
    return { action, classification: effective };
  }

  setMode(mode: Mode): void {
    if (mode === this.currentMode) return;
    this.currentMode = mode;
    this.emit({ type: "mode_changed", mode });
    if (mode === "auto") this.noticeAuto();
    this.reevaluate();
  }

  setProtectedFiles(protectedFiles: ProtectedFiles): void {
    this.protectedFiles = protectedFiles;
    this.reevaluate();
  }

  /** 승인 대기 중인 호출 수 */
  get pendingCount(): number {
    return this.pending.size;
  }

  async authorize(call: ToolCallForPolicy, signal?: AbortSignal): Promise<Authorization> {
    const decision = this.decide(call.classification);
    if (this.readOnlyMode && decision.classification.grade !== "read") {
      return { allowed: false, by: "policy", feedback: READ_ONLY_FEEDBACK, classification: decision.classification };
    }
    if (decision.action !== "ask") {
      return { allowed: true, action: decision.action, by: "policy", classification: decision.classification };
    }
    if (signal?.aborted === true) return { allowed: false, by: "cancel", classification: decision.classification };

    const preview = call.preview === undefined ? undefined : await call.preview().catch(() => undefined);
    const proposal = call.proposal === undefined ? undefined : await call.proposal().catch(() => undefined);
    const c = decision.classification;
    const request: ApprovalRequest = {
      id: `${this.idPrefix}${this.nextId++}`,
      tool: call.tool,
      input: call.input,
      grade: c.grade,
      mode: this.currentMode,
      ...(c.reason === undefined ? {} : { reason: c.reason }),
      ...(c.paths === undefined ? {} : { paths: c.paths }),
      ...(preview === undefined ? {} : { preview }),
    };
    const asked: ApprovalRequest = proposal === undefined ? request : { ...request, proposal };

    return new Promise<Authorization>((resolve) => {
      const controller = new AbortController();
      let done = false;
      const entry: Pending = {
        raw: call.classification,
        controller,
        id: request.id,
        settle: (result) => {
          if (done) return;
          done = true;
          this.pending.delete(entry);
          signal?.removeEventListener("abort", onCancel);
          controller.abort();
          this.emit({
            type: "approval_resolved",
            id: request.id,
            approved: result.allowed,
            by: result.by,
            ...(!result.allowed && result.feedback !== undefined ? { feedback: result.feedback } : {}),
          });
          resolve(result);
        },
      };
      const onCancel = (): void => entry.settle({ allowed: false, by: "cancel", classification: c });
      this.pending.add(entry);
      signal?.addEventListener("abort", onCancel, { once: true });
      this.emit({ type: "approval_request", request });

      this.approver(asked, controller.signal).then(
        (answer) =>
          entry.settle(
            answer.approved
              ? { allowed: true, action: "ask", by: "user", classification: c }
              : {
                  allowed: false,
                  by: "user",
                  classification: c,
                  ...(answer.feedback === undefined ? {} : { feedback: answer.feedback }),
                },
          ),
        (error: unknown) => {
          if (controller.signal.aborted) return;
          entry.settle({ allowed: false, by: "cancel", feedback: `승인을 받지 못했습니다: ${String(error)}`, classification: c });
        },
      );
    });
  }

  private reevaluate(): void {
    for (const entry of [...this.pending]) {
      const decision = this.decide(entry.raw);
      if (this.readOnlyMode && decision.classification.grade !== "read") {
        entry.settle({ allowed: false, by: "policy", feedback: READ_ONLY_FEEDBACK, classification: decision.classification });
        continue;
      }
      if (decision.action !== "ask") {
        entry.settle({ allowed: true, action: decision.action, by: "policy", classification: decision.classification });
      }
    }
  }

  private noticeAuto(): void {
    if (this.autoNoticeShown) return;
    this.autoNoticeShown = true;
    this.emit({ type: "notice", kind: "auto_mode", message: AUTO_MODE_NOTICE });
  }
}
