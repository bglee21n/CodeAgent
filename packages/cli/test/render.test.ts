import { describe, expect, it } from "vitest";
import { TaskRenderer } from "../src/render.js";

describe("TaskRenderer", () => {
  it("흘려 보낸 출력은 결과에서 다시 찍지 않는다", () => {
    const lines: string[] = [];
    const r = new TaskRenderer({ out: (l) => lines.push(l), err: (l) => lines.push(l) });
    r.render({ type: "tool_output", callId: "c1", text: "줄1\n줄" });
    r.render({ type: "tool_output", callId: "c1", text: "2" });
    r.render({ type: "tool_result", callId: "c1", tool: "run_command", ok: true, output: "종료 코드 0\n줄1\n줄2" });
    expect(lines).toEqual(["  │ 줄1", "  │ 줄2", "  ✓ 종료 코드 0"]);
  });

  it("흘려 보내지 않은 결과는 여러 줄을 보여 준다", () => {
    const lines: string[] = [];
    const r = new TaskRenderer({ out: (l) => lines.push(l), err: (l) => lines.push(l) });
    r.render({ type: "tool_result", callId: "c2", tool: "read_file", ok: false, output: "오류\n자세히" });
    expect(lines).toEqual(["  ✗ 오류", "  ✗ 자세히"]);
  });

  it("대기 순번은 바뀔 때만 그리고, 처리 시작을 알린다", () => {
    const lines: string[] = [];
    const r = new TaskRenderer({ out: (l) => lines.push(l), err: (l) => lines.push(l) });
    r.render({ type: "model_queue", position: 2, ahead: 1 });
    r.render({ type: "model_queue", position: 2, ahead: 1 });
    r.render({ type: "model_queue", position: 1, ahead: 0 });
    r.render({ type: "model_queue", position: 0, ahead: 0 });
    expect(lines).toEqual(["  대기 중 — 순번 2 (앞에 1건)", "  대기 중 — 순번 1 (앞에 0건)", "  차례가 와서 처리 시작"]);
  });
});
