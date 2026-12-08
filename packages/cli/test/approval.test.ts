import type { ApprovalRequest } from "@codeagent/core";
import { describe, expect, it } from "vitest";
import { createCliApprover, formatRequest, parseAnswer, printPolicyEvent } from "../src/approval.js";

const request: ApprovalRequest = {
  id: "a1",
  tool: "run_command",
  input: { command: "notepad" },
  grade: "exec",
  reason: "허용 목록에 없는 명령(notepad)",
  mode: "approve",
};

describe("parseAnswer", () => {
  it.each([
    ["y", { approved: true }],
    ["YES", { approved: true }],
    ["예", { approved: true }],
    ["", { approved: false }],
    ["n", { approved: false }],
    ["테스트 파일은 고치지 마", { approved: false, feedback: "테스트 파일은 고치지 마" }],
  ])("%j", (text, expected) => {
    expect(parseAnswer(text)).toEqual(expected);
  });
});

describe("createCliApprover", () => {
  it("요청을 그리고 답을 읽는다", async () => {
    const out: string[] = [];
    const approver = createCliApprover({ out: (l) => out.push(l), err: () => undefined }, { question: () => Promise.resolve("y") });
    expect(await approver(request, new AbortController().signal)).toEqual({ approved: true });
    expect(out).toEqual(["[승인 요청 a1] run_command — 명령 실행", "  이유: 허용 목록에 없는 명령(notepad)", "  명령: notepad"]);
  });

  it("묻는 중에 정책이 바뀌어 거두면 거절로 돌려준다", async () => {
    const controller = new AbortController();
    const approver = createCliApprover(
      { out: () => undefined, err: () => undefined },
      {
        question: (_q, { signal }) =>
          new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
      },
    );
    const pending = approver(request, controller.signal);
    controller.abort();
    expect(await pending).toEqual({ approved: false });
  });
});

describe("formatRequest·printPolicyEvent", () => {
  it("미리보기는 앞부분만", () => {
    const preview = Array.from({ length: 100 }, (_, i) => `+line ${i}`).join("\n");
    const lines = formatRequest({ ...request, grade: "write", input: {}, preview, paths: ["a.ts"] });
    expect(lines[0]).toBe("[승인 요청 a1] run_command — 파일 수정");
    expect(lines.at(-1)).toBe("  … (20줄 더)");
  });

  it("정책으로 풀린 승인을 알린다", () => {
    const out: string[] = [];
    printPolicyEvent({ out: (l) => out.push(l), err: () => undefined }, { type: "approval_resolved", id: "a1", approved: true, by: "policy" });
    expect(out).toEqual(["  → a1: 바뀐 정책으로 승인 없이 진행합니다"]);
  });
});
