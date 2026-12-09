import { describeTotals, displayPath, formatCost, verifyLabel, type TaskEvent } from "@codeagent/core";
import { printPolicyEvent } from "./approval.js";
import type { CliIo } from "./io.js";

const MAX_RESULT_LINES = 12;
const MAX_DIFF_LINES = 60;

function firstLines(text: string, max: number, indent: string): string[] {
  const lines = text.split("\n");
  const shown = lines.slice(0, max).map((l) => `${indent}${l}`);
  if (lines.length > max) shown.push(`${indent}… (${lines.length - max}줄 더)`);
  return shown;
}

function describeInput(tool: string, input: unknown): string {
  const i = (input ?? {}) as Record<string, unknown>;
  if (typeof i.command === "string") return i.command;
  if (typeof i.path === "string") return i.path;
  if (typeof i.pattern === "string") return i.pattern;
  if (typeof i.query === "string") return i.query;
  if (Array.isArray(i.paths)) return i.paths.join(", ");
  return tool;
}

const STATUS_LABEL: Readonly<Record<string, string>> = {
  done: "완료",
  verify_failed: "검증 실패",
  max_steps: "최대 단계 도달",
  cancelled: "중지됨",
  failed: "실패",
};

/** 작업 이벤트를 터미널에 그린다. 셸 출력 조각은 줄 단위로 모아 낸다. */
/** 외부 전송 크기(M33) */
export function formatBytes(bytes: number): string {
  return bytes < 1024 ? `${bytes}B` : `${(bytes / 1024).toFixed(1)}KB`;
}

/** 가린 종류별 수(M33): "assignment 1, known_secret 2" */
export function describeRedacted(redacted: Partial<Record<string, number>>): string {
  return Object.entries(redacted)
    .filter(([, n]) => (n ?? 0) > 0)
    .map(([kind, n]) => `${kind} ${String(n)}`)
    .join(", ");
}

export class TaskRenderer {
  private readonly partial = new Map<string, string>();
  /** 출력을 흘려 보여 준 호출 — 결과에서는 첫 줄(요약)만 낸다 */
  private readonly streamed = new Set<string>();
  /** 대기 순번은 바뀔 때만 그린다(게이트웨이가 몇 초마다 같은 순번을 다시 보낸다) */
  private queueShown: string | undefined;
  /** 외부 전송(M33)을 한 번 그렸다 */
  private externalShown = false;

  constructor(private readonly io: CliIo) {}

  private flush(callId: string): void {
    const rest = this.partial.get(callId);
    if (rest !== undefined && rest !== "") this.io.out(`  │ ${rest}`);
    this.partial.delete(callId);
  }

  render(event: TaskEvent): void {
    const io = this.io;
    switch (event.type) {
      case "task_started":
        io.out(`작업 ${event.taskId} — ${event.project}`);
        io.out(
          `  모델 ${event.model}, ${event.mode === "auto" ? "자동" : "승인"} 모드${event.readOnly ? "(읽기 전용 — 신뢰하지 않은 폴더)" : ""}, 형상 관리 ${event.vcs}`,
        );
        if (event.subprojects.length === 0) io.out("  서브 프로젝트 없음(언어 프로필이 감지되지 않음)");
        for (const sp of event.subprojects) {
          io.out(`  ${displayPath(sp.path)}: ${sp.languages.join(", ")} — 검증 ${verifyLabel(sp)}`);
        }
        return;
      case "agents_md_loaded": {
        const why = { root: "루트 규칙", goal: "지시문이 말한 서브 프로젝트", touch: "처음 다루는 서브 프로젝트" }[event.reason];
        const size = event.overLimit
          ? `${event.originalChars}자 → ${event.chars}자${event.summarized ? ", 금지 절 말고는 요약" : ""}`
          : `${event.chars}자`;
        io.out(`규칙 ${event.file} 를 실었습니다(${why}, ${size})`);
        if (event.summaryFile !== undefined) io.out(`  요약본: ${event.summaryFile}`);
        return;
      }
      case "tool_deferred":
        io.out(`  ↺ ${event.tool} 보류 — ${event.reason}(모델이 규칙을 보고 다시 부른다)`);
        return;
      case "subprojects_changed":
        io.out(`서브 프로젝트를 다시 찾았습니다: ${event.subprojects.map((sp) => displayPath(sp.path)).join(", ") || "(없음)"}`);
        return;
      case "notice":
        io.out(`알림: ${event.message}`);
        return;
      case "config_changed":
        if (event.error !== undefined) io.out(`설정: 다시 읽지 못해 이전 설정을 그대로 씁니다 — ${event.error}`);
        else io.out(`설정을 다시 읽었습니다${event.applied.length === 0 ? "" : ` (워크스페이스: ${event.applied.join(", ")})`}`);
        for (const r of event.rejected) io.out(`  워크스페이스 설정 무시: ${r}`);
        return;
      case "checkpoint":
        if (event.created) io.out(`체크포인트 ${event.id.slice(0, 8)} — ${event.label} (${event.durationMs}ms)`);
        return;
      case "plan":
        io.out("계획:");
        firstLines(event.text, 20, "  ").forEach((l) => io.out(l));
        return;
      case "model_start":
        io.out(event.phase === "plan" ? `… 계획 세우는 중${event.model === undefined ? "" : ` (계획 모델 ${event.model})`}` : `… 단계 ${event.step}: 모델 응답 기다리는 중`);
        return;
      case "model_delta":
        return;
      case "model_queue": {
        const key = `${event.position}/${event.ahead}`;
        if (key === this.queueShown) return;
        this.queueShown = event.position > 0 ? key : undefined;
        io.out(event.position > 0 ? `  대기 중 — 순번 ${event.position} (앞에 ${event.ahead}건)` : "  차례가 와서 처리 시작");
        return;
      }
      case "model_paused":
        return; // 묻는 쪽(createCliModelFailure)이 그린다
      case "model_resumed":
        io.out("  ▶ 다시 시도합니다");
        return;
      case "external_send":
        // 외부(상용) 공급자로 보냈다(M33): 첫 전송과 가린 것이 있을 때만 그린다(모든 기록은 작업 로그에)
        if (this.externalShown && event.total === 0) return;
        this.externalShown = true;
        io.out(`  ↗ 외부 모델로 보냄 ${formatBytes(event.bytes)}${event.total > 0 ? ` · 비밀값 가림 ${event.total}건(${describeRedacted(event.redacted)})` : " · 가린 값 없음"}`);
        return;
      case "model_retry":
        io.out(`  ${event.format ? "형식 오류로 다시 묻기" : "재시도"} ${event.attempt}회: ${event.reason}`);
        return;
      case "model_done": {
        const cached = event.cachedPromptTokens === undefined ? "" : `(캐시 ${event.cachedPromptTokens})`;
        const tokens = event.promptTokens === undefined ? "" : `, 토큰 ${event.promptTokens}${cached}+${event.completionTokens ?? 0}`;
        const cost = event.cost === undefined || event.currency === undefined ? "" : `, ${formatCost(event.cost, event.currency)}`;
        io.out(`  (${(event.durationMs / 1000).toFixed(1)}초${tokens}${cost})`);
        return;
      }
      case "assistant":
        if (event.text !== "") firstLines(event.text, 40, "◆ ").forEach((l) => io.out(l));
        return;
      case "tool_call":
        io.out(`▶ ${event.tool} ${describeInput(event.tool, event.input)}  [${event.grade} → ${event.action}]`);
        return;
      case "tool_output": {
        this.streamed.add(event.callId);
        const text = (this.partial.get(event.callId) ?? "") + event.text;
        const lines = text.split("\n");
        this.partial.set(event.callId, lines.pop() ?? "");
        for (const line of lines) io.out(`  │ ${line}`);
        return;
      }
      case "tool_result":
        this.flush(event.callId);
        if (this.streamed.delete(event.callId)) {
          io.out(`  ${event.ok ? "✓" : "✗"} ${event.output.split("\n")[0] ?? ""}`);
        } else if (event.diff !== undefined && event.ok) {
          io.out(`  ✓ ${event.output.split("\n")[0] ?? ""}`);
          firstLines(event.diff.trimEnd(), MAX_DIFF_LINES, "    ").forEach((l) => io.out(l));
        } else {
          firstLines(event.output.trimEnd(), MAX_RESULT_LINES, event.ok ? "  ✓ " : "  ✗ ").forEach((l) => io.out(l));
        }
        return;
      case "tool_denied":
        io.out(`  ✗ ${event.tool}: ${event.by === "cancel" ? "취소" : event.by === "policy" ? "정책이 막음" : "거절"}${event.feedback === undefined ? "" : ` — ${event.feedback}`}`);
        return;
      case "verify":
        io.out(`검증 ${event.ok ? "✓" : "✗"} ${event.command}${event.cwd === "" ? "" : ` [${event.cwd}]`} (${event.attempt}번째)`);
        return;
      case "model_changed":
        io.out(`  (모델: ${event.model}${event.reasoning === undefined ? "" : `, 추론 강도 ${event.reasoning}`} — 다음 모델 호출부터)`);
        return;
      case "context_compacted":
        io.out(`  (컨텍스트 압축: 약 ${event.beforeTokens} → ${event.afterTokens} 토큰)`);
        return;
      case "policy":
        printPolicyEvent(io, event.event);
        return;
      case "task_finished":
        io.out("");
        io.out(`${STATUS_LABEL[event.status] ?? event.status} — ${event.steps}단계`);
        if (event.status !== "done") io.out(`  ${event.summary}`);
        if (event.changedFiles.length > 0) io.out(`  바뀐 파일: ${event.changedFiles.join(", ")}`);
        if (event.usage !== undefined && event.usage.calls > 0) io.out(`  ${describeTotals(event.usage)}`);
        return;
    }
  }
}
