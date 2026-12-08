import { describe, expect, it } from "vitest";
import {
  ApprovalResponseSchema,
  ConfigSetParamsSchema,
  InitializeParamsSchema,
  Methods,
  QueueStatusParamsSchema,
  TaskEventParamsSchema,
  TaskStartParamsSchema,
  describeIssues,
} from "../src/index.js";

describe("protocol 스키마", () => {
  it("PRD 15.1 의 메시지 이름을 그대로 쓴다", () => {
    expect(Methods).toMatchObject({
      taskStart: "task/start",
      taskCancel: "task/cancel",
      taskEvent: "task/event",
      approvalRequest: "approval/request",
      configChanged: "config/changed",
      queueStatus: "queue/status",
    });
  });

  it("initialize: capabilities 가 없으면 빈 객체", () => {
    const parsed = InitializeParamsSchema.parse({ protocolVersion: 1, projectRoot: "D:/p", trusted: false });
    expect(parsed.capabilities).toEqual({});
    expect(InitializeParamsSchema.safeParse({ protocolVersion: 1, projectRoot: "", trusted: true }).success).toBe(false);
  });

  it("task/start: 빈 지시문·모르는 모드·추론 강도는 거부", () => {
    expect(TaskStartParamsSchema.safeParse({ goal: "   " }).success).toBe(false);
    expect(TaskStartParamsSchema.safeParse({ goal: "고쳐라", mode: "yolo" }).success).toBe(false);
    expect(TaskStartParamsSchema.safeParse({ goal: "고쳐라", reasoning: "max" }).success).toBe(false);
    expect(TaskStartParamsSchema.safeParse({ goal: "고쳐라", mode: "auto", reasoning: "low", maxSteps: 3 }).success).toBe(true);
  });

  it("config/set: 바꿀 값이 하나는 있어야 한다", () => {
    const empty = ConfigSetParamsSchema.safeParse({});
    expect(empty.success).toBe(false);
    if (!empty.success) expect(describeIssues(empty.error)).toContain("바꿀 값이 없습니다");
    expect(ConfigSetParamsSchema.safeParse({ mode: "approve" }).success).toBe(true);
  });

  it("approval/response 와 이벤트 바깥 모양", () => {
    expect(ApprovalResponseSchema.safeParse({ approved: "yes" }).success).toBe(false);
    expect(ApprovalResponseSchema.parse({ approved: false, feedback: "싫어" })).toEqual({ approved: false, feedback: "싫어" });
    expect(TaskEventParamsSchema.safeParse({ taskId: "t", event: { type: "notice", message: "m" } }).success).toBe(true);
    expect(TaskEventParamsSchema.safeParse({ taskId: "t", event: { message: "m" } }).success).toBe(false);
    expect(QueueStatusParamsSchema.parse(undefined)).toEqual({});
  });
});
