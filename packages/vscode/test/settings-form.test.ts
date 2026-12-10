import type { SettingField } from "@codeagent/protocol";
import { describe, expect, it } from "vitest";
import { editableIn, formatValue, groupFields, groupOf, matchesQuery, parseInput, scopeValue } from "../src/model/settings-form.js";

const field = (over: Partial<SettingField>): SettingField => ({
  key: "files.maxReadLines",
  kind: "number",
  value: 100,
  source: "default",
  userEditable: true,
  workspaceEditable: true,
  ...over,
});

describe("설정 화면 입력", () => {
  it("글 → 값(모양만 본다)", () => {
    expect(parseInput(field({ kind: "number" }), " 42 ")).toEqual({ ok: true, value: 42 });
    expect(parseInput(field({ kind: "number" }), "많이").ok).toBe(false);
    expect(parseInput(field({ kind: "boolean" }), "false")).toEqual({ ok: true, value: false });
    expect(parseInput(field({ kind: "enum", options: ["lf", "crlf"] }), "cr").ok).toBe(false);
    expect(parseInput(field({ kind: "list" }), "a\r\n\n b \n")).toEqual({ ok: true, value: ["a", "b"] });
    expect(parseInput(field({ kind: "json" }), '{"a":1}')).toEqual({ ok: true, value: { a: 1 } });
    expect(parseInput(field({ kind: "json" }), "{a:1}").ok).toBe(false);
    expect(parseInput(field({ kind: "string" }), "  ").ok).toBe(false);
  });

  it("값 → 글", () => {
    expect(formatValue({ kind: "list" }, ["a", "b"])).toBe("a\nb");
    expect(formatValue({ kind: "json" }, { a: 1 })).toBe('{\n  "a": 1\n}');
    expect(formatValue({ kind: "number" }, undefined)).toBe("");
  });

  it("범위별 편집 가능 여부와 그 범위의 값", () => {
    const f = field({ userValue: 300, workspaceValue: 100, workspaceEditable: false });
    expect(editableIn(f, "user", false)).toBe(true);
    expect(editableIn(f, "workspace", true)).toBe(false);
    expect(editableIn(field({}), "workspace", false)).toBe(false);
    expect(scopeValue(f, "user")).toBe(300);
    expect(scopeValue(f, "workspace")).toBe(100);
  });

  it("묶음 순서", () => {
    const groups = groupFields([field({ key: "shell.maxOutputBytes" }), field({ key: "policy.defaultMode" }), field({ key: "defaultModel" }), field({ key: "allowedModels" })]);
    expect(groups.map((g) => g.group)).toEqual(["모델", "승인 정책", "셸 명령"]);
    expect(groups[0]?.fields.map((f) => f.key)).toEqual(["defaultModel", "allowedModels"]);
  });
});

describe("설정 화면 찾기·묶음(UI 설정 1단계)", () => {
  it("키·이름·설명·묶음 이름에서 모든 낱말을 찾는다", () => {
    const f = { key: "policy.allowedCommands", label: "승인 없이 돌릴 명령", description: "워크스페이스는 빼기만 합니다." };
    expect(matchesQuery(f, "")).toBe(true);
    expect(matchesQuery(f, "명령 빼기")).toBe(true);
    expect(matchesQuery(f, "allowedcommands")).toBe(true);
    expect(matchesQuery(f, "승인 정책")).toBe(true);
    expect(matchesQuery(f, "명령 타임아웃")).toBe(false);
  });

  it("모든 묶음 이름이 한국어", () => {
    for (const top of ["tools", "mcp", "lsp", "commercial", "routing"]) expect(groupOf(`${top}.x`)).toMatch(/[가-힣]/);
  });
});
