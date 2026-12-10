/**
 * 채팅 화면 상태(3단계 계획 M19). 코어의 TaskEvent 를 화면 항목으로 바꾼다 — 화면 상태는 확장 쪽에 두고 웹뷰는 그리기만 한다
 * (웹뷰를 닫았다 열어도 잃지 않는다). 그리는 규칙은 CLI 렌더러(packages/cli/src/render.ts)와 맞춘다. VS Code API 를 쓰지 않는다.
 */
import type { ApplyRuleResult, ApprovalRequest, AttachmentParam, Grade, Mode, PolicyAction, RuleCandidate, TaskEvent, TaskFinishedParams, TaskStatus, TaskSummary } from "@codeagent/protocol";

/** 다음 작업에 붙일 맥락 칩(UI 2단계). param 은 코어로 보내는 위치뿐 — 내용은 코어가 읽는다 */
export interface AttachmentChip {
  id: string;
  label: string;
  /** 풍선 도움말 */
  detail: string;
  param: AttachmentParam;
}

export interface FileStat {
  path: string;
  added: number;
  removed: number;
  binary: boolean;
}

/** 도구 출력·모델 출력을 화면에 남기는 최대 글자 수(넘으면 앞을 자른다) */
/** 작업 호출량·비용 한 줄(코어 cost.describeTotals 와 같은 모양 — 확장은 코어를 import 하지 않는다) */
export function describeUsage(t: { calls: number; promptTokens: number; completionTokens: number; cachedPromptTokens: number; costs: Record<string, number> }): string {
  const cached = t.cachedPromptTokens > 0 ? `(캐시 ${t.cachedPromptTokens})` : "";
  const money = (a: number): string => (a === 0 || Math.abs(a) >= 1 ? a.toFixed(2) : Math.abs(a) >= 0.0001 ? a.toFixed(4) : a.toPrecision(2));
  const costs = Object.entries(t.costs).map(([c, a]) => `${money(a)} ${c}`);
  return `모델 호출 ${t.calls}회 · 입력 ${t.promptTokens}${cached} · 출력 ${t.completionTokens} 토큰${costs.length === 0 ? "" : ` · ${costs.join(" + ")}`}`;
}

export const MAX_TEXT = 20_000;

/** 코어 attachments.ts 의 제목(확장은 코어를 import 하지 않는다) */
export const ATTACHMENT_MARKER = "\n\n## 사용자가 붙인 맥락";

export type Entry =
  | { kind: "goal"; id: string; text: string; /** 붙인 맥락 이름 */ attachments?: string[] }
  | { kind: "info"; id: string; text: string; tone: "muted" | "warn" | "error" }
  | { kind: "plan"; id: string; text: string }
  | { kind: "assistant"; id: string; text: string }
  | { kind: "reasoning"; id: string; text: string }
  | {
      kind: "tool";
      id: string;
      tool: string;
      target: string;
      grade: Grade;
      action: PolicyAction;
      reason?: string;
      status: "running" | "ok" | "fail" | "denied" | "deferred";
      output: string;
      diff?: string;
      changedFiles?: string[];
      note?: string;
    }
  | { kind: "verify"; id: string; command: string; cwd: string; ok: boolean; output: string; attempt: number }
  | {
      kind: "approval";
      id: string;
      tool: string;
      target: string;
      grade: Grade;
      reason?: string;
      preview?: string;
      paths: string[];
      /** 명령 실행 승인의 실행 폴더(프로젝트 기준, 루트는 ".") */
      cwd?: string;
      state: "pending" | "approved" | "rejected" | "withdrawn";
      feedback?: string;
      /** 명령 실행 승인 때 저장하지 않은 편집기 파일 수(M23) */
      dirtyFiles?: number;
    }
  /** AGENTS.md 규칙 후보(4단계 M30) — 작업이 끝난 뒤 온다 */
  | {
      kind: "rules";
      id: string;
      taskId: string;
      items: RuleItem[];
      /** 자동 반영(사용자 범위 autoApplyAdditions)으로 이미 쓴 추가 */
      applied: { rule: string; file: string; diff?: string; checkpoint?: string }[];
      error?: string;
    }
  | {
      kind: "summary";
      id: string;
      status: TaskStatus | "error";
      summary: string;
      steps: number;
      changedFiles: string[];
      startCheckpoint?: string;
      /** 호출량·비용 한 줄(5단계 M35) */
      usage?: string;
      /** 파일마다 더한·뺀 줄 수(체크포인트 numstat, UI 2단계) */
      fileStats?: FileStat[];
      /** 이 화면에서 하나씩 되돌린 파일 */
      restored?: string[];
    };

export type RuleState = "pending" | "working" | ApplyRuleResult["status"] | "dismissed";

export interface RuleItem extends RuleCandidate {
  state: RuleState;
  note?: string;
  /** 반영 전 체크포인트(반영했을 때만 — 카드의 "반영 전으로 되돌리기") */
  checkpoint?: string;
}

export interface ChatHeader {
  model: string;
  mode: Mode;
  readOnly: boolean;
  vcs: string;
}

export interface ChatSnapshot {
  busy: boolean;
  taskId?: string;
  /** 지난 작업을 보고 있으면 그 ID(읽기 전용) */
  viewing?: string;
  header?: ChatHeader;
  queue?: { position: number; ahead: number };
  entries: Entry[];
  history?: TaskSummary[];
  /** 다음 작업에 붙일 맥락 */
  attachments?: AttachmentChip[];
  /** 마지막 모델 호출의 입력 토큰(맥락 사용량 게이지) */
  contextTokens?: number;
}

export const STATUS_LABEL: Readonly<Record<TaskStatus | "error", string>> = {
  done: "완료",
  verify_failed: "검증 실패",
  max_steps: "최대 단계 도달",
  cancelled: "중지됨",
  failed: "실패",
  error: "오류",
};

export function describeInput(tool: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  if (typeof i["command"] === "string") return i["command"];
  if (typeof i["path"] === "string") return i["path"];
  if (typeof i["pattern"] === "string") return i["pattern"];
  if (typeof i["query"] === "string") return i["query"];
  if (Array.isArray(i["paths"])) return i["paths"].join(", ");
  return tool;
}

function commandCwd(input: unknown): { cwd?: string } {
  const i = (input ?? {}) as Record<string, unknown>;
  if (typeof i["command"] !== "string") return {};
  return { cwd: typeof i["cwd"] === "string" && i["cwd"] !== "" ? i["cwd"] : "." };
}

function clip(text: string): string {
  return text.length > MAX_TEXT ? `…(앞 ${text.length - MAX_TEXT}자 생략)\n${text.slice(-MAX_TEXT)}` : text;
}

export class ChatState {
  private entries: Entry[] = [];
  private busy = false;
  private taskId: string | undefined;
  private viewing: string | undefined;
  private header: ChatHeader | undefined;
  private queue: { position: number; ahead: number } | undefined;
  /** 이 작업에서 외부 전송(M33)을 한 번 그렸다 */
  private externalShown = false;
  private history: TaskSummary[] | undefined;
  private attachments: AttachmentChip[] = [];
  private contextTokens: number | undefined;
  private seq = 0;
  /** 지금 흘려 쓰는 모델 출력 항목 */
  private streaming: { content?: string; reasoning?: string; phase: "plan" | "act" } = { phase: "act" };
  private readonly listeners = new Set<() => void>();

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const l of this.listeners) l();
  }

  private nextId(prefix: string): string {
    return `${prefix}${++this.seq}`;
  }

  private find<K extends Entry["kind"]>(kind: K, id: string): Extract<Entry, { kind: K }> | undefined {
    return this.entries.find((e): e is Extract<Entry, { kind: K }> => e.kind === kind && e.id === id);
  }

  private info(text: string, tone: "muted" | "warn" | "error" = "muted"): void {
    this.entries.push({ kind: "info", id: this.nextId("i"), text, tone });
  }

  snapshot(): ChatSnapshot {
    return {
      busy: this.busy,
      entries: this.entries,
      ...(this.taskId === undefined ? {} : { taskId: this.taskId }),
      ...(this.viewing === undefined ? {} : { viewing: this.viewing }),
      ...(this.header === undefined ? {} : { header: this.header }),
      ...(this.queue === undefined ? {} : { queue: this.queue }),
      ...(this.history === undefined ? {} : { history: this.history }),
      ...(this.attachments.length === 0 ? {} : { attachments: this.attachments }),
      ...(this.contextTokens === undefined ? {} : { contextTokens: this.contextTokens }),
    };
  }

  /** 맥락 칩 더하기(같은 대상이면 바꾼다) */
  addAttachment(chip: Omit<AttachmentChip, "id">): void {
    const key = JSON.stringify(chip.param);
    const same = this.attachments.findIndex((a) => JSON.stringify(a.param) === key);
    const next = { ...chip, id: this.nextId("c") };
    if (same >= 0) this.attachments[same] = next;
    else this.attachments.push(next);
    this.changed();
  }

  removeAttachment(id: string): void {
    this.attachments = this.attachments.filter((a) => a.id !== id);
    this.changed();
  }

  /** 작업 시작: 칩을 넘기고 비운다 */
  takeAttachments(): AttachmentChip[] {
    const taken = this.attachments;
    this.attachments = [];
    return taken;
  }

  /** 마지막 요약 항목(파일별 줄 수·되돌리기) */
  lastSummary(): Extract<Entry, { kind: "summary" }> | undefined {
    return this.entries.findLast((e): e is Extract<Entry, { kind: "summary" }> => e.kind === "summary");
  }

  setFileStats(entryId: string, stats: FileStat[]): void {
    const e = this.find("summary", entryId);
    if (e === undefined) return;
    const changed = new Set(e.changedFiles);
    e.fileStats = stats.filter((s) => changed.has(s.path));
    this.changed();
  }

  markRestored(entryId: string, file: string): void {
    const e = this.find("summary", entryId);
    if (e === undefined) return;
    e.restored = [...new Set([...(e.restored ?? []), file])];
    this.changed();
  }

  closeHistory(): void {
    this.history = undefined;
    this.changed();
  }

  /** 기록 목록에서 하나 뺀다(코어에서 지운 뒤) */
  removeHistory(taskId: string): void {
    if (this.history === undefined) return;
    this.history = this.history.filter((t) => t.taskId !== taskId);
    this.changed();
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get currentTask(): string | undefined {
    return this.taskId;
  }

  /** 새 작업을 시작했다(응답의 taskId 전) — 지난 화면을 비운다 */
  begin(goal: string, attachments: readonly string[] = []): void {
    this.entries = [{ kind: "goal", id: this.nextId("g"), text: goal, ...(attachments.length === 0 ? {} : { attachments: [...attachments] }) }];
    this.contextTokens = undefined;
    this.busy = true;
    this.viewing = undefined;
    this.queue = undefined;
    this.externalShown = false;
    this.streaming = { phase: "act" };
    this.changed();
  }

  started(taskId: string): void {
    this.taskId = taskId;
    this.changed();
  }

  /** 시작하지 못했다(설정 오류 등) */
  failedToStart(message: string): void {
    this.busy = false;
    this.info(message, "error");
    this.changed();
  }

  apply(event: TaskEvent): void {
    this.applyQuiet(event);
    this.changed();
  }

  private applyQuiet(event: TaskEvent): void {
    switch (event.type) {
      case "task_started":
        this.header = { model: event.model, mode: event.mode, readOnly: event.readOnly, vcs: event.vcs };
        if (event.readOnly) this.info("신뢰하지 않은 폴더 — 읽기 전용으로 진행합니다.", "warn");
        if (event.subprojects.length > 0) {
          this.info(`서브 프로젝트 ${event.subprojects.length}개: ${event.subprojects.map((s) => `${s.path === "" ? "(루트)" : s.path} ${s.languages.join("·")}`).join(", ")}`);
        }
        return;
      case "notice":
        this.info(event.message, "warn");
        return;
      case "config_changed":
        if (event.error !== undefined) this.info(`설정 파일을 읽지 못해 이전 설정을 씁니다: ${event.error}`, "error");
        else this.info(`설정을 다시 읽었습니다${event.rejected.length > 0 ? ` — 무시한 워크스페이스 값: ${event.rejected.join(", ")}` : ""}`);
        return;
      case "checkpoint":
      case "model_done":
        if (event.type === "model_done") {
          this.queue = undefined;
          if (event.promptTokens !== undefined) this.contextTokens = event.promptTokens;
        }
        return;
      case "plan":
        this.entries.push({ kind: "plan", id: this.nextId("p"), text: event.text });
        return;
      case "model_start":
        this.streaming = { phase: event.phase };
        // 계획 모델(M36)이 작업 모델과 다르면 한 줄 알린다
        if (event.model !== undefined) this.info(`계획 모델: ${event.model}`);
        return;
      case "model_delta": {
        this.queue = undefined;
        // 계획 단계의 본문은 plan 이벤트로 한 번에 그린다
        if (event.channel === "content" && this.streaming.phase === "plan") return;
        const kind = event.channel === "content" ? "assistant" : "reasoning";
        const id = event.channel === "content" ? this.streaming.content : this.streaming.reasoning;
        const entry = id === undefined ? undefined : this.find(kind, id);
        if (entry !== undefined) entry.text = clip(entry.text + event.text);
        else {
          const newId = this.nextId(kind === "assistant" ? "a" : "r");
          this.entries.push({ kind, id: newId, text: event.text });
          if (kind === "assistant") this.streaming.content = newId;
          else this.streaming.reasoning = newId;
        }
        return;
      }
      case "model_paused":
        this.info(`모델 서버에 닿지 못해 작업을 멈췄습니다(${event.code}): ${event.message} — 대화와 체크포인트는 그대로입니다. 알림에서 다시 시도하거나 중지하세요.`, "warn");
        return;
      case "model_resumed":
        this.info("모델 호출을 다시 시도합니다.");
        return;
      case "external_send": {
        // 외부(상용) 공급자로 보냈다(M33): 첫 전송과 가린 것이 있을 때만(모든 기록은 작업 로그에)
        if (this.externalShown && event.total === 0) return;
        this.externalShown = true;
        const kb = event.bytes < 1024 ? `${event.bytes}B` : `${(event.bytes / 1024).toFixed(1)}KB`;
        const kinds = Object.entries(event.redacted)
          .filter(([, n]) => (n ?? 0) > 0)
          .map(([k, n]) => `${k} ${String(n)}`)
          .join(", ");
        this.info(`외부 모델로 보냄 ${kb}${event.total > 0 ? ` · 비밀값 가림 ${event.total}건(${kinds})` : " · 가린 값 없음"}`);
        return;
      }
      case "model_retry":
        this.info(`모델 응답 재시도 ${event.attempt}회: ${event.reason}`, "warn");
        return;
      case "model_queue":
        this.queue = event.position === 0 ? undefined : { position: event.position, ahead: event.ahead };
        return;
      case "assistant": {
        const id = this.streaming.content;
        const entry = id === undefined ? undefined : this.find("assistant", id);
        if (entry !== undefined) entry.text = event.text;
        else if (event.text.trim() !== "") this.entries.push({ kind: "assistant", id: this.nextId("a"), text: event.text });
        this.streaming = { phase: this.streaming.phase };
        return;
      }
      case "tool_call":
        this.streaming = { phase: this.streaming.phase };
        this.entries.push({
          kind: "tool",
          id: event.callId,
          tool: event.tool,
          target: describeInput(event.tool, event.input),
          grade: event.grade,
          action: event.action,
          status: "running",
          output: "",
          ...(event.reason === undefined ? {} : { reason: event.reason }),
        });
        return;
      case "tool_output": {
        const entry = this.find("tool", event.callId);
        if (entry !== undefined) entry.output = clip(entry.output + event.text);
        return;
      }
      case "tool_result": {
        const entry = this.find("tool", event.callId);
        if (entry === undefined) return;
        entry.status = event.ok ? "ok" : "fail";
        entry.output = clip(event.output);
        if (event.diff !== undefined) entry.diff = clip(event.diff);
        if (event.changedFiles !== undefined) entry.changedFiles = event.changedFiles;
        return;
      }
      case "tool_denied": {
        const entry = this.find("tool", event.callId);
        if (entry === undefined) return;
        entry.status = "denied";
        const by = event.by === "user" ? "사용자가 거절" : event.by === "policy" ? "정책으로 거부" : "취소";
        entry.note = event.feedback === undefined ? by : `${by}: ${event.feedback}`;
        return;
      }
      case "tool_deferred": {
        const entry = this.find("tool", event.callId);
        if (entry === undefined) return;
        entry.status = "deferred";
        entry.note = event.reason;
        return;
      }
      case "verify":
        this.entries.push({
          kind: "verify",
          id: this.nextId("v"),
          command: event.command,
          cwd: event.cwd,
          ok: event.ok,
          output: clip(event.output),
          attempt: event.attempt,
        });
        return;
      case "agents_md_loaded":
        this.info(
          `규칙 파일을 실었습니다: ${event.file}${event.summarized ? ` (요약 ${event.chars}/${event.originalChars}자)` : ""}${event.overLimit ? " — 상한 초과" : ""}`,
          event.overLimit ? "warn" : "muted",
        );
        return;
      case "subprojects_changed":
        this.info(`서브 프로젝트를 다시 찾았습니다(${event.subprojects.length}개)`);
        return;
      case "model_changed":
        if (this.header !== undefined) this.header = { ...this.header, model: event.model };
        this.info(`모델: ${event.model}${event.reasoning === undefined ? "" : `, 추론 강도 ${event.reasoning}`} (다음 모델 호출부터)`);
        return;
      case "context_compacted":
        this.info(`문맥을 줄였습니다: ${event.beforeTokens} → ${event.afterTokens} 토큰`);
        this.contextTokens = event.afterTokens;
        return;
      case "policy": {
        const p = event.event;
        if (p.type === "mode_changed" && this.header !== undefined) {
          this.header = { ...this.header, mode: p.mode };
          this.info(`모드: ${p.mode === "auto" ? "자동" : "승인"} (다음 도구 호출부터)`);
        } else if (p.type === "notice") this.info(p.message, "warn");
        else if (p.type === "read_only_changed" && this.header !== undefined) this.header = { ...this.header, readOnly: p.readOnly };
        return;
      }
      case "rule_candidates":
        if (event.candidates.length === 0 && event.applied.length === 0 && event.error === undefined) return;
        this.entries.push({
          kind: "rules",
          id: this.nextId("r"),
          taskId: this.taskId ?? this.viewing ?? "",
          items: event.candidates.map((c) => ({ ...c, state: "pending" })),
          applied: event.applied.map((a) => ({ rule: a.rule, file: a.file, ...(a.diff === undefined ? {} : { diff: clip(a.diff) }), ...(a.checkpoint === undefined ? {} : { checkpoint: a.checkpoint }) })),
          ...(event.error === undefined ? {} : { error: event.error }),
        });
        return;
      case "task_finished":
        this.entries.push({
          kind: "summary",
          id: this.nextId("s"),
          status: event.status,
          summary: event.summary,
          steps: event.steps,
          changedFiles: event.changedFiles,
          ...(event.startCheckpoint === undefined ? {} : { startCheckpoint: event.startCheckpoint }),
          ...(event.usage === undefined || event.usage.calls === 0 ? {} : { usage: describeUsage(event.usage) }),
        });
        return;
    }
  }

  /** task/finished: 결과가 없으면(코어 오류·비정상 종료) 오류 요약을 붙인다 */
  finish(params: TaskFinishedParams): void {
    if (params.taskId !== this.taskId) return;
    this.busy = false;
    this.queue = undefined;
    for (const e of this.entries) if (e.kind === "approval" && e.state === "pending") e.state = "withdrawn";
    for (const e of this.entries) if (e.kind === "tool" && e.status === "running") e.status = "fail";
    if (params.result === undefined) {
      this.entries.push({ kind: "summary", id: this.nextId("s"), status: "error", summary: params.error ?? "작업이 끝나지 못했습니다", steps: 0, changedFiles: [] });
    }
    this.history = undefined;
    this.changed();
  }

  addApproval(request: ApprovalRequest, dirtyFiles?: number): string {
    const id = request.id;
    this.entries.push({
      kind: "approval",
      id,
      tool: request.tool,
      target: describeInput(request.tool, request.input),
      grade: request.grade,
      paths: request.paths ?? [],
      ...commandCwd(request.input),
      state: "pending",
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      ...(request.preview === undefined ? {} : { preview: clip(request.preview) }),
      ...(dirtyFiles === undefined || dirtyFiles === 0 ? {} : { dirtyFiles }),
    });
    this.changed();
    return id;
  }

  resolveApproval(id: string, state: "approved" | "rejected" | "withdrawn", feedback?: string): void {
    const entry = this.find("approval", id);
    if (entry === undefined || entry.state !== "pending") return;
    entry.state = state;
    if (feedback !== undefined && feedback !== "") entry.feedback = feedback;
    this.changed();
  }

  /** 규칙 후보 하나의 상태를 바꾼다(반영 요청 중·결과) */
  setRule(entryId: string, candidateId: string, state: RuleState, note?: string, checkpoint?: string): RuleItem | undefined {
    const entry = this.find("rules", entryId);
    const item = entry?.items.find((i) => i.id === candidateId);
    if (item === undefined) return undefined;
    item.state = state;
    if (note === undefined) delete item.note;
    else item.note = note;
    if (checkpoint === undefined) delete item.checkpoint;
    else item.checkpoint = checkpoint;
    this.changed();
    return item;
  }

  rules(entryId: string): Extract<Entry, { kind: "rules" }> | undefined {
    return this.find("rules", entryId);
  }

  pendingApproval(id: string): boolean {
    return this.find("approval", id)?.state === "pending";
  }

  setHistory(history: TaskSummary[]): void {
    this.history = history;
    this.changed();
  }

  /** 지난 작업 하나를 읽기 전용으로 보여 준다(진행 중이면 무시) */
  showPast(taskId: string, goal: string, events: TaskEvent[]): void {
    if (this.busy) return;
    // 붙인 맥락(코어가 지시문 뒤에 붙인 본문)은 지시문 칸에 그리지 않는다
    const marker = goal.indexOf(ATTACHMENT_MARKER);
    const text = marker < 0 ? goal : goal.slice(0, marker).trimEnd();
    this.entries = [{ kind: "goal", id: this.nextId("g"), text, ...(marker < 0 ? {} : { attachments: ["붙인 맥락"] }) }];
    this.viewing = taskId;
    this.taskId = undefined;
    this.header = undefined;
    this.streaming = { phase: "act" };
    for (const event of events) this.applyQuiet(event);
    this.history = undefined;
    this.changed();
  }

  clear(): void {
    if (this.busy) return;
    this.entries = [];
    this.viewing = undefined;
    this.header = undefined;
    this.history = undefined;
    this.changed();
  }
}
