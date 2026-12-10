import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeSettings, setPath, validateSetting, writeUserSetting } from "../../src/config/editor.js";
import { loadLayers } from "../../src/config/layers.js";

let dir: string;
let userFile: string;
let project: string;

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "codeagent-editor-"));
  userFile = path.join(dir, "config", "settings.json");
  project = path.join(dir, "project");
  mkdirSync(path.dirname(userFile), { recursive: true });
  mkdirSync(path.join(project, ".vscode"), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const ctx = (): { userFile: string; projectRoot: string } => ({ userFile, projectRoot: project });

describe("설정 화면(M22)", () => {
  it("값마다 출처와 범위별 편집 가능 여부", () => {
    writeFileSync(userFile, JSON.stringify({ files: { maxReadLines: 300 } }));
    writeFileSync(path.join(project, ".vscode", "settings.json"), '{\n  // 주석\n  "codeagent.files.maxReadLines": 100\n}');
    const fields = describeSettings({ effective: loadLayers({ userFile, projectRoot: project, trusted: true }), projectRoot: project, trusted: true });
    const lines = fields.find((f) => f.key === "files.maxReadLines");
    expect(lines).toMatchObject({ kind: "number", value: 100, source: "workspace", userValue: 300, workspaceValue: 100, userEditable: true, workspaceEditable: true });
    // 셸 실행 파일·체크포인트는 사용자 범위에서만
    expect(fields.find((f) => f.key === "shell.executable")?.workspaceEditable).toBe(false);
    expect(fields.find((f) => f.key === "checkpoint.enabled")?.workspaceEditable).toBe(false);
    // 깊은 객체는 통째로, 워크스페이스 전용 키
    expect(fields.find((f) => f.key === "profiles.gemma-small")?.kind).toBe("json");
    expect(fields.find((f) => f.key === "allowedModels")).toMatchObject({ userEditable: false, workspaceEditable: true });
    expect(fields.some((f) => f.key === "version")).toBe(false);
  });

  it("모든 키에 한국어 이름·설명, 선택 항목(계획 모델·월 한도)과 빼기만 하는 목록의 범위(UI 설정 1단계)", () => {
    writeFileSync(userFile, JSON.stringify({ policy: { allowedCommands: ["mvn -q test"] } }));
    const fields = describeSettings({ effective: loadLayers({ userFile, projectRoot: project, trusted: true }), projectRoot: project, trusted: true });
    expect(fields.filter((f) => f.label === undefined || f.description === undefined).map((f) => f.key)).toEqual([]);
    expect(fields.find((f) => f.key === "routing.plan")).toMatchObject({ kind: "enum", label: "계획 모델", workspaceEditable: false });
    expect(fields.some((f) => f.key === "routing")).toBe(false);
    expect(fields.find((f) => f.key === "commercial.monthlyLimit")?.kind).toBe("json");
    expect(fields.find((f) => f.key === "policy.allowedCommands")?.subsetOf).toEqual(["mvn -q test"]);
    expect(fields.find((f) => f.key === "allowedModels")?.subsetOf).toEqual(["local-gemma"]);
    // 선택 항목도 저장 검증을 지난다
    expect(validateSetting("user", "routing.plan", "local-gemma", ctx()).ok).toBe(true);
    expect(validateSetting("user", "routing.plan", "없는-모델", ctx()).ok).toBe(false);
    expect(validateSetting("user", "commercial.monthlyLimit", { currency: "USD", amount: 50 }, ctx()).ok).toBe(true);
  });

  it("신뢰하지 않으면 워크스페이스 파일을 읽지 않는다", () => {
    writeFileSync(path.join(project, ".vscode", "settings.json"), JSON.stringify({ "codeagent.files.maxReadLines": 100 }));
    const fields = describeSettings({ effective: loadLayers({ userFile, projectRoot: project, trusted: false }), projectRoot: project, trusted: false });
    expect(fields.find((f) => f.key === "files.maxReadLines")?.workspaceValue).toBeUndefined();
  });

  it("워크스페이스 범위에서 넓히는 값은 검증을 지나지 못한다(narrow.ts 규칙 그대로)", () => {
    writeFileSync(userFile, JSON.stringify({ files: { maxReadLines: 300 } }));
    expect(validateSetting("workspace", "files.maxReadLines", 100, ctx())).toEqual({ ok: true, issues: [] });
    expect(validateSetting("workspace", "files.maxReadLines", 5000, ctx()).ok).toBe(false);
    expect(validateSetting("workspace", "policy.defaultMode", "auto", ctx()).issues[0]).toContain("자동 모드");
    expect(validateSetting("workspace", "shell.executable", "cmd.exe", ctx()).ok).toBe(false);
    expect(validateSetting("workspace", "policy.allowAuto", false, ctx()).ok).toBe(true);
    expect(validateSetting("workspace", "files.maxReadLines", undefined, ctx()).ok).toBe(true);
  });

  it("사용자 범위는 스키마를 지나야 쓰고, 다른 키는 그대로 둔다", () => {
    writeFileSync(userFile, JSON.stringify({ files: { maxReadLines: 300 }, retry: { attempts: 2 } }));
    expect(validateSetting("user", "files.maxReadLines", -1, ctx()).ok).toBe(false);
    expect(validateSetting("user", "allowedModels", ["x"], ctx()).ok).toBe(false);
    expect(() => writeUserSetting(userFile, "files.maxReadLines", "많이")).toThrow();
    expect(JSON.parse(readFileSync(userFile, "utf8"))).toEqual({ files: { maxReadLines: 300 }, retry: { attempts: 2 } });
    writeUserSetting(userFile, "files.maxReadLines", 500);
    writeUserSetting(userFile, "retry.attempts", undefined);
    expect(JSON.parse(readFileSync(userFile, "utf8"))).toEqual({ files: { maxReadLines: 500 }, retry: {} });
  });

  it("setPath 는 원본을 바꾸지 않는다", () => {
    const a = { x: { y: 1 } };
    expect(setPath(a, "x.z", 2)).toEqual({ x: { y: 1, z: 2 } });
    expect(a).toEqual({ x: { y: 1 } });
  });

  it("VS Code 확장이 선언한 워크스페이스 키 = 코어가 워크스페이스에서 받는 키(규칙을 확장에 따로 두지 않는다)", () => {
    const pkg = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../../vscode/package.json"), "utf8")) as {
      contributes: { configuration: { properties: Record<string, unknown> } };
    };
    const declared = Object.keys(pkg.contributes.configuration.properties).map((k) => k.replace(/^codeagent\./, "")).sort();
    const fields = describeSettings({ effective: loadLayers({ userFile, projectRoot: project, trusted: true }), projectRoot: project, trusted: true });
    expect(declared).toEqual(fields.filter((f) => f.workspaceEditable).map((f) => f.key).sort());
  });
});
