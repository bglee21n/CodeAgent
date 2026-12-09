import type { ApprovalRequest, ApprovalResponse } from "@codeagent/protocol";
import { describe, expect, it } from "vitest";
import { ApprovalFlow, confirmText, diffTitle, type ApprovalPorts, type DiffDocs } from "../src/model/approval-flow.js";

const fileReq = (id: string, created = false): ApprovalRequest => ({
  id,
  tool: created ? "write_file" : "edit_file",
  input: { path: "src/a.ts" },
  grade: "write",
  mode: "approve",
  paths: ["src/a.ts"],
  preview: "+hi",
  proposal: { path: "src/a.ts", before: created ? "" : "hello\n", after: "hi\n", created },
});
const cmdReq = (id: string, grade: ApprovalRequest["grade"] = "exec"): ApprovalRequest => ({
  id,
  tool: "run_command",
  input: { command: "git push", cwd: "web" },
  grade,
  mode: "approve",
  reason: "원격 반영",
});

function setup(options: { confirm?: boolean; reason?: string | undefined } = {}) {
  const opened: Array<{ folder: string; docs: DiffDocs }> = [];
  const closed: string[] = [];
  const confirms: string[] = [];
  const notified: string[] = [];
  const answers: Array<{ id: string; answer: ApprovalResponse; folder: string }> = [];
  const ports: ApprovalPorts = {
    openDiff: (folder, docs) => {
      opened.push({ folder, docs });
      return Promise.resolve(`doc:${docs.key}`);
    },
    closeDiff: (id) => closed.push(id),
    notify: (folder, r) => notified.push(`${folder}/${r.id}`),
    confirm: (message) => {
      confirms.push(message);
      return Promise.resolve(options.confirm ?? true);
    },
    askReason: () => Promise.resolve("reason" in options ? options.reason : "이유"),
  };
  const ref: { flow?: ApprovalFlow } = {};
  const flow = new ApprovalFlow(ports, (id, answer, folder) => {
    answers.push({ id, answer, folder });
    // 채팅 쪽이 답을 넘기면 approvalUi.closed 를 부른다
    ref.flow?.closed(id, folder);
    return true;
  });
  ref.flow = flow;
  return { flow, opened, closed, confirms, notified, answers };
}

describe("ApprovalFlow — 편집기가 열리는 중에 누른 승인(M24 에서 발견)", () => {
  it("diff 편집기를 띄우는 await 가 끝나기 전에도 문서로 요청을 찾는다", async () => {
    let release: () => void = () => undefined;
    const answers: string[] = [];
    const ports: ApprovalPorts = {
      openDiff: (_folder, docs, ready) => {
        ready?.(`doc:${docs.key}`);
        return new Promise((resolve) => (release = () => resolve(`doc:${docs.key}`)));
      },
      closeDiff: () => undefined,
      confirm: () => Promise.resolve(true),
      askReason: () => Promise.resolve(""),
    };
    const ref: { flow?: ApprovalFlow } = {};
    const flow = new ApprovalFlow(ports, (id, _answer, folder) => {
      answers.push(id);
      ref.flow?.closed(id, folder);
      return true;
    });
    ref.flow = flow;
    const opening = flow.opened("f1", fileReq("a1"));
    // 편집기는 보이지만 vscode.diff 의 await 는 아직
    await Promise.resolve();
    const found = flow.forDocument("doc:p1");
    expect(found).toEqual({ id: "a1", folderKey: "f1" });
    await flow.approve("a1", "f1");
    release();
    await opening;
    expect(answers).toEqual(["a1"]);
    expect(flow.forDocument("doc:p1")).toBeUndefined();
  });
});

describe("ApprovalFlow", () => {
  it("파일 승인 요청은 diff 편집기(지금 ↔ 제안)를 열고 알린다", async () => {
    const t = setup();
    await t.flow.opened("f1", fileReq("a1"));
    expect(t.opened).toEqual([{ folder: "f1", docs: { key: "p1", path: "src/a.ts", before: "hello\n", after: "hi\n", title: "a.ts (지금 ↔ 제안 — 승인 대기)" } }]);
    expect(t.notified).toEqual(["f1/a1"]);
    expect(t.flow.forDocument("doc:p1")).toEqual({ id: "a1", folderKey: "f1" });
  });

  it("명령 승인 요청은 diff 편집기를 열지 않는다", async () => {
    const t = setup();
    await t.flow.opened("f1", cmdReq("a1"));
    expect(t.opened).toHaveLength(0);
    expect(await t.flow.show("a1", "f1")).toBe(false);
  });

  it("diff 편집기에서 승인하면 답을 넘기고 편집기를 닫는다", async () => {
    const t = setup();
    await t.flow.opened("f1", fileReq("a1"));
    expect(await t.flow.approve("a1", "f1")).toBe(true);
    expect(t.answers).toEqual([{ id: "a1", answer: { approved: true }, folder: "f1" }]);
    expect(t.closed).toEqual(["doc:p1"]);
    expect(t.confirms).toHaveLength(0);
    expect(t.flow.size).toBe(0);
    // 이미 답한 요청에는 다시 답하지 않는다
    expect(await t.flow.approve("a1", "f1")).toBe(false);
  });

  it("거절은 이유를 물어 넘긴다. 입력 창을 취소하면 거절하지 않는다", async () => {
    const t = setup();
    await t.flow.opened("f1", fileReq("a1"));
    expect(await t.flow.reject("a1", "f1")).toBe(true);
    expect(t.answers[0]?.answer).toEqual({ approved: false, feedback: "이유" });

    const c = setup({ reason: undefined });
    await c.flow.opened("f1", fileReq("a1"));
    expect(await c.flow.reject("a1", "f1")).toBe(false);
    expect(c.answers).toHaveLength(0);
    expect(c.closed).toHaveLength(0);

    const e = setup({ reason: "   " });
    await e.flow.opened("f1", fileReq("a1"));
    await e.flow.reject("a1", "f1");
    expect(e.answers[0]?.answer).toEqual({ approved: false });
  });

  it("destructive 명령은 확인 창을 한 번 더 띄우고, 취소하면 답하지 않는다", async () => {
    const t = setup({ confirm: false });
    await t.flow.opened("f1", cmdReq("a1", "destructive"));
    expect(await t.flow.approve("a1")).toBe(false);
    expect(t.confirms).toHaveLength(1);
    expect(t.answers).toHaveLength(0);

    const ok = setup({ confirm: true });
    await ok.flow.opened("f1", cmdReq("a1", "destructive"));
    expect(await ok.flow.approve("a1")).toBe(true);
    expect(ok.answers[0]?.answer).toEqual({ approved: true });

    const plain = setup({ confirm: false });
    await plain.flow.opened("f1", cmdReq("a1", "exec"));
    expect(await plain.flow.approve("a1")).toBe(true);
    expect(plain.confirms).toHaveLength(0);
  });

  it("코어가 거두면(모드 변경) 열린 diff 편집기를 닫는다", async () => {
    const t = setup();
    await t.flow.opened("f1", fileReq("a1"));
    t.flow.closed("a1", "f1");
    expect(t.closed).toEqual(["doc:p1"]);
    expect(t.flow.forDocument("doc:p1")).toBeUndefined();
    expect(await t.flow.approve("a1", "f1")).toBe(false);
  });

  it("diff 편집기를 닫아도 요청은 남아 다시 열 수 있다", async () => {
    const t = setup();
    await t.flow.opened("f1", fileReq("a1"));
    expect(await t.flow.show("a1")).toBe(true);
    expect(t.opened).toHaveLength(2);
    expect(t.flow.forDocument("doc:p1")).toEqual({ id: "a1", folderKey: "f1" });
  });

  it("폴더가 달라 승인 번호가 같아도 섞이지 않는다", async () => {
    const t = setup();
    await t.flow.opened("f1", fileReq("a1"));
    await t.flow.opened("f2", fileReq("a1"));
    expect(t.opened.map((o) => o.docs.key)).toEqual(["p1", "p2"]);
    await t.flow.approve("a1", "f2");
    expect(t.answers).toEqual([{ id: "a1", answer: { approved: true }, folder: "f2" }]);
    expect(t.closed).toEqual(["doc:p2"]);
    expect(t.flow.forDocument("doc:p1")).toEqual({ id: "a1", folderKey: "f1" });
  });

  it("확인 창이 떠 있는 동안 거둬지면 승인하지 않는다", async () => {
    let release: (v: boolean) => void = () => undefined;
    const answers: string[] = [];
    const flow: ApprovalFlow = new ApprovalFlow(
      {
        openDiff: () => Promise.resolve("d"),
        closeDiff: () => undefined,
        confirm: () => new Promise<boolean>((r) => (release = r)),
        askReason: () => Promise.resolve(""),
      },
      (id) => {
        answers.push(id);
        return true;
      },
    );
    await flow.opened("f1", cmdReq("a1", "destructive"));
    const pending = flow.approve("a1", "f1");
    flow.closed("a1", "f1");
    release(true);
    expect(await pending).toBe(false);
    expect(answers).toHaveLength(0);
  });
});

describe("문구", () => {
  it("새 파일은 새 파일 제안 제목", () => {
    expect(diffTitle({ path: "a/b.ts", before: "", after: "x", created: true })).toBe("b.ts (새 파일 제안 — 승인 대기)");
  });
  it("확인 창에 명령·실행 폴더·등급·이유", () => {
    expect(confirmText(cmdReq("a1", "destructive")).detail).toBe("명령: git push\n실행 폴더: web\n등급: destructive\n이유: 원격 반영");
  });
});
