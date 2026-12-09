import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { GRADES, type Classification, type Grade } from "../../src/policy/grades.js";
import { PolicyGate, type ApprovalAnswer, type ApprovalRequest, type PolicyEvent } from "../../src/policy/gate.js";
import { ProtectedFiles } from "../../src/policy/protected.js";
import { actionFor, MODES, POLICY_TABLE, type Mode } from "../../src/policy/table.js";
import { settings } from "../helpers/project.js";

const PRD = path.resolve(import.meta.dirname, "../../../../코딩 에이전트 기획서 (PRD) 초안.md");

describe("정책 표", () => {
  it("PRD 15.3 표와 같다", () => {
    const text = readFileSync(PRD, "utf8");
    const section = text.slice(text.indexOf("### 15.3"), text.indexOf("### 15.4"));
    const fromDoc: Record<string, Record<Mode, string>> = {};
    for (const line of section.split("\n")) {
      const m = /^\| `(\w+)` \|.*\| `(\w+)` \| `(\w+)` \|$/.exec(line.trim());
      if (m?.[1] !== undefined && m[2] !== undefined && m[3] !== undefined) fromDoc[m[1]] = { approve: m[2], auto: m[3] };
    }
    expect(Object.keys(fromDoc).sort()).toEqual([...GRADES].sort());
    expect(fromDoc).toEqual(POLICY_TABLE);
  });

  it("삭제·네트워크·보호 파일·그 밖의 명령은 두 모드 모두 승인", () => {
    for (const grade of ["write_protected", "exec", "network", "destructive"] as const) {
      for (const mode of MODES) expect(actionFor(grade, mode)).toBe("ask");
    }
  });
});

describe("ProtectedFiles", () => {
  it("폴더를 적으면 그 아래 파일도 지킨다(끝의 / 는 있어도 없어도)", () => {
    const p = new ProtectedFiles(["generated/", "legacy", "web/dist", "src/gen/**"], "linux");
    for (const rel of ["generated/format.js", "generated/a/b.js", "legacy/money.py", "api/legacy/x.py", "web/dist/app.js", "src/gen/x.ts", "pkg/web/dist/a.js"]) {
      expect(p.matches(rel), rel).toBe(true);
    }
    for (const rel of ["src/generated.js", "legacy.py", "web/distribution/a.js", "dist/app.js", "src/format.js"]) {
      expect(p.matches(rel), rel).toBe(false);
    }
  });

  const protectedFiles = ProtectedFiles.fromSettings(settings, "win32");

  it.each([
    "package.json",
    "web/package.json",
    "PACKAGE.JSON",
    ".npmrc",
    "eslint.config.js",
    "pom.xml",
    "module-a/pom.xml",
    ".mvn/wrapper/maven-wrapper.properties",
    "sub/.mvn/jvm.config",
    "conftest.py",
    "tests/conftest.py",
    "build.gradle.kts",
    "composer.json",
    "AGENTS.md",
    "sub/AGENTS.md",
    ".vscode/settings.json",
    ".vscode/tasks.json",
  ])("%s 는 보호 파일", (rel) => {
    expect(protectedFiles.matches(rel)).toBe(true);
  });

  it.each(["src/App.java", "package.json.bak", "src/pom.xml.txt", "README.md", "tests/test_conftest.py"])("%s 는 아니다", (rel) => {
    expect(protectedFiles.matches(rel)).toBe(false);
  });

  it("write 만 write_protected 로 올린다", () => {
    expect(protectedFiles.apply({ grade: "write", paths: ["src/a.ts", "package.json"] })).toMatchObject({
      grade: "write_protected",
      reason: "보호 파일 수정(package.json)",
    });
    expect(protectedFiles.apply({ grade: "write", paths: ["src/a.ts"] }).grade).toBe("write");
    expect(protectedFiles.apply({ grade: "read", paths: ["package.json"] }).grade).toBe("read");
  });
});

/** 답을 손으로 주는 승인자 */
function manualApprover() {
  const requests: { request: ApprovalRequest; signal: AbortSignal; answer: (a: ApprovalAnswer) => void }[] = [];
  const approver = (request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> =>
    new Promise((resolve) => requests.push({ request, signal, answer: resolve }));
  return { approver, requests };
}

function gate(mode: Mode, approver = manualApprover()) {
  const events: PolicyEvent[] = [];
  const g = new PolicyGate({
    mode,
    protectedFiles: ProtectedFiles.fromSettings(settings, "win32"),
    approver: approver.approver,
    onEvent: (e) => events.push(e),
  });
  return { g, events, ...approver };
}

const call = (classification: Classification) => ({ tool: "t", input: {}, classification });
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("PolicyGate", () => {
  const combos = GRADES.flatMap((grade) => MODES.map((mode) => [grade, mode] as [Grade, Mode]));

  it.each(combos)("%s × %s 는 표대로", async (grade, mode) => {
    const { g, requests } = gate(mode);
    const expected = POLICY_TABLE[grade][mode];
    const pending = g.authorize(call({ grade, paths: ["src/a.ts"] }));
    await tick();
    if (expected === "ask") {
      expect(requests).toHaveLength(1);
      requests[0]?.answer({ approved: true });
      expect(await pending).toMatchObject({ allowed: true, action: "ask", by: "user" });
    } else {
      expect(requests).toHaveLength(0);
      expect(await pending).toMatchObject({ allowed: true, action: expected, by: "policy" });
    }
  });

  it("자동 모드에서도 보호 파일 수정은 승인을 받고, 요청에 미리보기를 싣는다", async () => {
    const { g, requests } = gate("auto");
    const pending = g.authorize({ ...call({ grade: "write", paths: ["web/package.json"] }), preview: () => Promise.resolve("--- diff") });
    await tick();
    expect(requests[0]?.request).toMatchObject({ grade: "write_protected", preview: "--- diff", paths: ["web/package.json"] });
    requests[0]?.answer({ approved: false, feedback: "스크립트는 바꾸지 마" });
    expect(await pending).toMatchObject({ allowed: false, by: "user", feedback: "스크립트는 바꾸지 마" });
  });

  it("파일 제안(바뀌기 전·후)은 승인자에게만 가고 approval_request 이벤트에는 싣지 않는다", async () => {
    const { g, requests, events } = gate("approve");
    const proposal = { path: "a.ts", before: "a\n", after: "b\n", created: false };
    const pending = g.authorize({ ...call({ grade: "write", paths: ["a.ts"] }), preview: () => Promise.resolve("-a\n+b"), proposal: () => Promise.resolve(proposal) });
    await tick();
    expect(requests[0]?.request.proposal).toEqual(proposal);
    const asked = events.find((e) => e.type === "approval_request");
    expect(asked).toMatchObject({ request: { preview: "-a\n+b" } });
    expect(JSON.stringify(asked)).not.toContain("proposal");
    requests[0]?.answer({ approved: true });
    expect(await pending).toMatchObject({ allowed: true, by: "user" });
  });

  it("승인 대기 중 자동 모드로 바꾸면 일반 수정은 새 정책(report)으로 진행하고 묻기를 거둔다", async () => {
    const { g, requests, events } = gate("approve");
    const write = g.authorize(call({ grade: "write", paths: ["src/a.ts"] }));
    const exec = g.authorize(call({ grade: "exec" }));
    await tick();
    expect(g.pendingCount).toBe(2);
    g.setMode("auto");
    expect(await write).toMatchObject({ allowed: true, action: "report", by: "policy" });
    expect(requests[0]?.signal.aborted).toBe(true);
    expect(g.pendingCount).toBe(1);
    expect(requests[1]?.signal.aborted).toBe(false);
    requests[1]?.answer({ approved: true });
    expect(await exec).toMatchObject({ allowed: true, by: "user" });
    expect(events.map((e) => e.type)).toEqual([
      "approval_request",
      "approval_request",
      "mode_changed",
      "notice",
      "approval_resolved",
      "approval_resolved",
    ]);
  });

  it("보호 파일 목록이 바뀌면 대기 중인 호출을 다시 판정한다", async () => {
    const { g, requests } = gate("auto");
    const pending = g.authorize(call({ grade: "write", paths: ["package.json"] }));
    await tick();
    expect(requests).toHaveLength(1);
    g.setProtectedFiles(new ProtectedFiles([]));
    expect(await pending).toMatchObject({ allowed: true, action: "report", by: "policy" });
  });

  it("모드 변경은 다음 호출부터 적용된다", async () => {
    const { g } = gate("auto");
    expect(await g.authorize(call({ grade: "write", paths: ["a.ts"] }))).toMatchObject({ action: "report" });
    g.setMode("approve");
    expect(g.decide({ grade: "write", paths: ["a.ts"] }).action).toBe("ask");
  });

  it("중지 신호가 오면 거절(cancel)로 끝내고 묻기를 거둔다", async () => {
    const { g, requests } = gate("approve");
    const controller = new AbortController();
    const pending = g.authorize(call({ grade: "exec" }), controller.signal);
    await tick();
    controller.abort();
    expect(await pending).toMatchObject({ allowed: false, by: "cancel" });
    expect(requests[0]?.signal.aborted).toBe(true);
  });

  it("자동 모드 알림은 한 번만", () => {
    const { g, events } = gate("auto");
    g.setMode("approve");
    g.setMode("auto");
    expect(events.filter((e) => e.type === "notice")).toHaveLength(1);
  });
});
