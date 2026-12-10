import type { ApprovalRequest, TaskEvent } from "@codeagent/protocol";
import { describe, expect, it } from "vitest";
import { ATTACHMENT_MARKER, ChatState, MAX_TEXT } from "../src/model/chat-state.js";

const started: TaskEvent = {
  type: "task_started",
  taskId: "t1",
  goal: "고쳐라",
  project: "p",
  mode: "approve",
  readOnly: false,
  model: "gemma",
  vcs: "git",
  languages: [],
  verifyCommands: [],
  subprojects: [],
  detectMs: 1,
  detectFiles: 1,
};

function run(events: TaskEvent[]): ChatState {
  const s = new ChatState();
  s.begin("고쳐라");
  s.started("t1");
  for (const e of events) s.apply(e);
  return s;
}

describe("ChatState", () => {
  it("계획 단계 본문은 plan 으로 한 번, 실행 단계 본문은 흘려 쓴 뒤 assistant 로 확정", () => {
    const s = run([
      started,
      { type: "model_start", step: 0, phase: "plan" },
      { type: "model_delta", channel: "content", text: "1. 고친다" },
      { type: "plan", text: "1. 고친다" },
      { type: "model_start", step: 1, phase: "act" },
      { type: "model_delta", channel: "reasoning", text: "생각" },
      { type: "model_delta", channel: "content", text: "고쳤" },
      { type: "model_delta", channel: "content", text: "습니다" },
      { type: "assistant", text: "고쳤습니다." },
    ]);
    const kinds = s.snapshot().entries.map((e) => e.kind);
    expect(kinds).toEqual(["goal", "plan", "reasoning", "assistant"]);
    expect(s.snapshot().entries.at(-1)).toMatchObject({ kind: "assistant", text: "고쳤습니다." });
    expect(s.snapshot().header).toMatchObject({ model: "gemma", mode: "approve" });
  });

  it("도구 호출 → 출력 조각 → 결과, 거절은 이유와 함께", () => {
    const s = run([
      started,
      { type: "tool_call", step: 1, callId: "c1", tool: "run_command", input: { command: "npm test" }, grade: "exec", action: "ask" },
      { type: "tool_output", callId: "c1", text: "ok 1\n" },
      { type: "tool_result", callId: "c1", tool: "run_command", ok: true, output: "통과" },
      { type: "tool_call", step: 2, callId: "c2", tool: "edit_file", input: { path: "a.txt" }, grade: "write", action: "ask" },
      { type: "tool_denied", callId: "c2", tool: "edit_file", by: "user", feedback: "싫어" },
    ]);
    const [, c1, c2] = s.snapshot().entries;
    expect(c1).toMatchObject({ kind: "tool", target: "npm test", status: "ok", output: "통과" });
    expect(c2).toMatchObject({ kind: "tool", target: "a.txt", status: "denied", note: "사용자가 거절: 싫어" });
  });

  it("대기 순번은 상태로만, 처리가 시작되면 지운다", () => {
    const s = run([started, { type: "model_queue", position: 2, ahead: 1 }]);
    expect(s.snapshot().queue).toEqual({ position: 2, ahead: 1 });
    s.apply({ type: "model_queue", position: 0, ahead: 0 });
    expect(s.snapshot().queue).toBeUndefined();
  });

  it("승인 카드: 대기 → 승인, 작업이 끝나면 남은 카드는 거둔다", () => {
    const s = run([started]);
    const req = (id: string): ApprovalRequest => ({ id, tool: "edit_file", input: { path: "a.txt" }, grade: "write", mode: "approve", preview: "+hi" });
    s.addApproval(req("a1"));
    s.addApproval(req("a2"), 3);
    expect(s.pendingApproval("a1")).toBe(true);
    s.resolveApproval("a1", "approved");
    s.resolveApproval("a1", "rejected");
    expect(s.snapshot().entries.find((e) => e.id === "a1")).toMatchObject({ state: "approved" });
    s.finish({ taskId: "t1", error: "코어가 비정상 종료했습니다" });
    expect(s.snapshot().entries.find((e) => e.id === "a2")).toMatchObject({ state: "withdrawn", dirtyFiles: 3 });
    expect(s.snapshot().entries.at(-1)).toMatchObject({ kind: "summary", status: "error" });
    expect(s.isBusy).toBe(false);
  });

  it("다른 작업의 끝은 무시하고, 긴 출력은 자른다", () => {
    const s = run([started, { type: "tool_call", step: 1, callId: "c1", tool: "run_command", input: { command: "x" }, grade: "exec", action: "auto" }]);
    s.apply({ type: "tool_output", callId: "c1", text: "a".repeat(MAX_TEXT + 100) });
    const tool = s.snapshot().entries.at(-1);
    expect(tool?.kind === "tool" && tool.output.length).toBeLessThan(MAX_TEXT + 50);
    s.finish({ taskId: "다른 작업" });
    expect(s.isBusy).toBe(true);
  });

  it("규칙 후보(M30): 작업이 끝난 뒤 와도 그 작업에 붙고, 반영·버리기 상태를 바꾼다", () => {
    const s = run([started]);
    s.finish({ taskId: "t1", error: "x" });
    const candidate = { id: "c1", sentence: "앞으로 탭", rule: "탭을 쓴다", file: "AGENTS.md", heading: "규칙", newHeading: true, newFile: false, common: false };
    s.apply({ type: "rule_candidates", candidates: [candidate], applied: [{ candidateId: "c0", rule: "로그 금지", status: "applied", file: "AGENTS.md", diff: "+- 로그 금지" }] });
    const entry = s.snapshot().entries.at(-1);
    expect(entry).toMatchObject({ kind: "rules", taskId: "t1", items: [{ id: "c1", state: "pending" }], applied: [{ rule: "로그 금지", diff: "+- 로그 금지" }] });
    const id = entry?.id ?? "";
    s.setRule(id, "c1", "working");
    expect(s.setRule(id, "c1", "applied", "AGENTS.md", "cp1")).toMatchObject({ state: "applied", note: "AGENTS.md", checkpoint: "cp1" });
    expect(s.setRule(id, "없음", "dismissed")).toBeUndefined();
    // 빈 후보 알림은 그리지 않는다
    const before = s.snapshot().entries.length;
    s.apply({ type: "rule_candidates", candidates: [], applied: [] });
    expect(s.snapshot().entries).toHaveLength(before);
  });

  it("지난 작업을 읽기 전용으로 다시 그린다", () => {
    const s = new ChatState();
    s.showPast("t0", "예전 일", [started, { type: "task_finished", status: "done", summary: "끝", steps: 2, changedFiles: ["a.txt"], startCheckpoint: "abc" }]);
    const snap = s.snapshot();
    expect(snap.viewing).toBe("t0");
    expect(snap.entries.at(-1)).toMatchObject({ kind: "summary", status: "done", changedFiles: ["a.txt"], startCheckpoint: "abc" });
  });

  it("맥락 칩: 같은 대상은 하나로, 시작하면 넘기고 비운다(UI 2단계)", () => {
    const s = new ChatState();
    s.addAttachment({ label: "a.ts", detail: "src/a.ts", param: { kind: "file", path: "src/a.ts" } });
    s.addAttachment({ label: "a.ts", detail: "src/a.ts", param: { kind: "file", path: "src/a.ts" } });
    s.addAttachment({ label: "변경 내용", detail: "diff", param: { kind: "diff" } });
    expect(s.snapshot().attachments?.map((a) => a.label)).toEqual(["a.ts", "변경 내용"]);
    const first = s.snapshot().attachments?.[1]?.id ?? "";
    s.removeAttachment(first);
    const taken = s.takeAttachments();
    expect(taken.map((a) => a.label)).toEqual(["a.ts"]);
    expect(s.snapshot().attachments).toBeUndefined();
    s.begin("고쳐라", taken.map((a) => a.label));
    expect(s.snapshot().entries[0]).toMatchObject({ kind: "goal", attachments: ["a.ts"] });
  });

  it("맥락 사용량은 마지막 모델 호출의 입력 토큰, 줄이면 줄인 뒤 값", () => {
    const s = run([started, { type: "model_done", step: 1, durationMs: 5, promptTokens: 1200, completionTokens: 10 }]);
    expect(s.snapshot().contextTokens).toBe(1200);
    s.apply({ type: "context_compacted", beforeTokens: 1200, afterTokens: 400, removedMessages: 3 });
    expect(s.snapshot().contextTokens).toBe(400);
  });

  it("요약의 파일별 줄 수는 바뀐 파일만, 되돌린 파일을 표시한다", () => {
    const s = run([started]);
    s.apply({ type: "task_finished", taskId: "t1", status: "done", summary: "끝", steps: 1, changedFiles: ["a.txt"], startCheckpoint: "abcd1234" } as unknown as TaskEvent);
    const summary = s.lastSummary();
    expect(summary).toBeDefined();
    s.setFileStats(summary?.id ?? "", [{ path: "a.txt", added: 1, removed: 2, binary: false }, { path: "x.txt", added: 1, removed: 0, binary: false }]);
    s.markRestored(summary?.id ?? "", "a.txt");
    expect(s.lastSummary()).toMatchObject({ fileStats: [{ path: "a.txt", added: 1, removed: 2 }], restored: ["a.txt"] });
  });

  it("지난 작업을 열면 붙인 맥락 본문은 지시문 칸에서 뺀다", () => {
    const s = new ChatState();
    s.showPast("t9", "고쳐라" + ATTACHMENT_MARKER + " 본문", []);
    expect(s.snapshot().entries[0]).toMatchObject({ kind: "goal", text: "고쳐라", attachments: ["붙인 맥락"] });
  });
});
