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
});
