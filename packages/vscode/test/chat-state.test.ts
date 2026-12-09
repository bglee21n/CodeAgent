import type { ApprovalRequest, TaskEvent } from "@codeagent/protocol";
import { describe, expect, it } from "vitest";
import { ChatState, MAX_TEXT } from "../src/model/chat-state.js";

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
});
