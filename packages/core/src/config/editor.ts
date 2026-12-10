/**
 * 설정 화면의 코어 쪽(3단계 계획 M22): 값 목록(출처 포함)·바꾸기 전 검증·사용자 파일 쓰기.
 * 규칙은 여기서 새로 만들지 않는다 — 사용자 범위는 설정 스키마(parseSettings), 워크스페이스 범위는 narrow.ts 의
 * applyWorkspace 에 바꿀 값을 넣어 보고 거부되는지로 판단한다. 확장은 이 결과만 그린다.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { parseJsonc } from "../vcs/exec.js";
import { leafKeys, sourceOf, workspaceSettingsFile, type EffectiveSettings, type SettingsLayer } from "./layers.js";
import { loadSettings, mergeSettings, parseSettings, SettingsError } from "./load.js";
import { applyWorkspace, workspaceSection } from "./narrow.js";
import { DEFAULT_SETTINGS } from "./defaults.js";
import type { Settings } from "./schema.js";
import { settingDoc } from "./labels.js";

export type SettingScope = "user" | "workspace";
export type FieldKind = "boolean" | "number" | "string" | "enum" | "list" | "json";

export interface SettingField {
  /** 점으로 이은 키(워크스페이스 파일에서는 codeagent. 를 앞에 붙인다) */
  key: string;
  kind: FieldKind;
  /** 유효 값(모든 층을 합친 뒤) */
  value: unknown;
  source: SettingsLayer;
  options?: string[];
  /** 사용자 파일에 적힌 값(없으면 기본값을 쓴다) */
  userValue?: unknown;
  /** 워크스페이스 파일에 적힌 값 */
  workspaceValue?: unknown;
  /** 사용자 범위에서 바꿀 수 있는지(워크스페이스 전용 키는 false) */
  userEditable: boolean;
  /** 워크스페이스 범위에서 바꿀 수 있는지(narrow.ts 가 받는 키) */
  workspaceEditable: boolean;
  /** 화면 이름·설명(config/labels.ts) */
  label?: string;
  description?: string;
  /** 워크스페이스에서 이 목록 안에서만 고른다(빼기만 — 사용자 설정의 목록) */
  subsetOf?: string[];
}

/** 통째로 JSON 으로 보이는 키(속이 깊은 객체) */
const COLLAPSE = [/^profiles\.[^.]+/, /^languages\.[^.]+/, /^shell\.envSet/];
/** 화면에 내지 않는 키 */
const HIDDEN = new Set(["version"]);
/** 워크스페이스에만 있는 키(사용자 설정의 models 를 줄인다) */
const WORKSPACE_ONLY = ["allowedModels"];

function collapse(key: string): string {
  for (const re of COLLAPSE) {
    const m = re.exec(key);
    if (m !== null) return m[0];
  }
  return key;
}

export function getPath(obj: unknown, key: string): unknown {
  let cur: unknown = obj;
  for (const part of key.split(".")) {
    if (typeof cur !== "object" || cur === null || Array.isArray(cur)) return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/** 새 객체에 key 를 value 로(undefined 면 지운다). 빈 부모 객체는 남겨 둔다 */
export function setPath(obj: Record<string, unknown>, key: string, value: unknown): Record<string, unknown> {
  const out = structuredClone(obj);
  const parts = key.split(".");
  let cur: Record<string, unknown> = out;
  for (const part of parts.slice(0, -1)) {
    const next = cur[part];
    if (typeof next !== "object" || next === null || Array.isArray(next)) cur[part] = {};
    cur = cur[part] as Record<string, unknown>;
  }
  const last = parts.at(-1) ?? "";
  if (value === undefined) delete cur[last];
  else cur[last] = value;
  return out;
}

function kindOf(key: string, value: unknown): { kind: FieldKind; options?: string[] } {
  const enums: Record<string, string[]> = {
    "policy.defaultMode": ["approve", "auto"],
    "files.newFileEncoding": ["utf8", "utf8-bom", "cp949"],
    "files.newFileEol": ["lf", "crlf"],
  };
  const known = enums[key];
  if (known !== undefined) return { kind: "enum", options: known };
  if (typeof value === "boolean") return { kind: "boolean" };
  if (typeof value === "number") return { kind: "number" };
  if (typeof value === "string") return { kind: "string" };
  if (Array.isArray(value) && value.every((v) => typeof v === "string")) return { kind: "list" };
  return { kind: "json" };
}

function readUserRaw(file: string): Record<string, unknown> {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new SettingsError(file, [`읽을 수 없습니다: ${(error as Error).message}`]);
  }
  try {
    const raw: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("객체가 아닙니다");
    return raw as Record<string, unknown>;
  } catch (error) {
    throw new SettingsError(file, [`JSON 형식이 아닙니다: ${(error as Error).message}`]);
  }
}

/** 워크스페이스 파일의 codeagent 부분(없거나 못 읽으면 {}) */
export function readWorkspaceSection(projectRoot: string): Record<string, unknown> {
  try {
    const text = readFileSync(workspaceSettingsFile(projectRoot), "utf8");
    return workspaceSection(parseJsonc(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text)) ?? {};
  } catch {
    return {};
  }
}

/** 이 키를 워크스페이스가 받는가 — narrow.ts 에 값을 넣어 보고 "바꿀 수 없는 설정"으로 거부되는지 본다 */
function workspaceAccepts(user: Settings, key: string, value: unknown): boolean {
  const probe = applyWorkspace(user, setPath({}, key, value));
  return !probe.rejected.some((r) => (r.key === key || key.startsWith(`${r.key}.`) || r.key.startsWith(`${key}.`)) && r.reason.includes("바꿀 수 없는"));
}

export interface DescribeInput {
  effective: EffectiveSettings;
  projectRoot: string;
  trusted: boolean;
}

export function describeSettings(input: DescribeInput): SettingField[] {
  const { effective } = input;
  const user = loadSettings(effective.userFile).settings;
  const userRaw = readUserRaw(effective.userFile);
  const ws = input.trusted ? readWorkspaceSection(input.projectRoot) : {};
  const keys = [...new Set(leafKeys(effective.settings).map(collapse))].filter((k) => !HIDDEN.has(k));
  const fields: SettingField[] = keys.map((key) => {
    const value = getPath(effective.settings, key);
    const userValue = getPath(userRaw, key);
    const workspaceValue = getPath(ws, key);
    // 속이 깊은 객체(프로필·언어)는 워크스페이스에서 바꿀 수 있는 하위 키가 있어도 화면에서는 파일을 직접 고친다
    const deep = COLLAPSE.some((re) => re.test(key)) || key === "models";
    return {
      key,
      ...kindOf(key, value),
      value,
      source: sourceOf(effective, key),
      ...(userValue === undefined ? {} : { userValue }),
      ...(workspaceValue === undefined ? {} : { workspaceValue }),
      userEditable: true,
      workspaceEditable: !deep && workspaceAccepts(user, key, value),
    };
  });
  for (const key of WORKSPACE_ONLY) {
    const ids = effective.settings.models.map((m) => m.id);
    const workspaceValue = getPath(ws, key);
    fields.push({
      key,
      kind: "list",
      options: user.models.map((m) => m.id),
      value: ids,
      source: effective.workspace?.applied.includes(key) === true ? "workspace" : "default",
      ...(workspaceValue === undefined ? {} : { workspaceValue }),
      userEditable: false,
      workspaceEditable: true,
    });
  }
  const defaultModel = fields.find((f) => f.key === "defaultModel");
  if (defaultModel !== undefined) {
    defaultModel.kind = "enum";
    defaultModel.options = effective.settings.models.map((m) => m.id);
  }
  // 값이 없을 수 있는 키(선택 항목)도 화면에 낸다
  const ids = effective.settings.models.map((m) => m.id);
  const optional: Array<{ key: string; kind: FieldKind; options?: string[] }> = [
    { key: "routing.plan", kind: "enum", options: ids },
    { key: "commercial.monthlyLimit", kind: "json" },
  ];
  for (const o of optional) {
    const at = fields.findIndex((f) => f.key === o.key || f.key === o.key.split(".")[0]);
    const userValue = getPath(userRaw, o.key);
    const workspaceValue = getPath(ws, o.key);
    const field: SettingField = {
      key: o.key,
      kind: o.kind,
      ...(o.options === undefined ? {} : { options: o.options }),
      value: getPath(effective.settings, o.key),
      source: sourceOf(effective, o.key),
      ...(userValue === undefined ? {} : { userValue }),
      ...(workspaceValue === undefined ? {} : { workspaceValue }),
      userEditable: true,
      workspaceEditable: false,
    };
    if (at >= 0) fields.splice(at, 1, field);
    else fields.push(field);
  }
  // 워크스페이스는 빼기만 하는 목록: 사용자 설정의 목록이 고를 수 있는 범위
  const subsets: Record<string, string[]> = {
    allowedModels: user.models.map((m) => m.id),
    "policy.allowedCommands": user.policy.allowedCommands,
    "shell.envAllow": user.shell.envAllow,
  };
  for (const f of fields) {
    const doc = settingDoc(f.key);
    if (doc !== undefined) {
      f.label = doc.label;
      f.description = doc.description;
    }
    const subset = subsets[f.key];
    if (subset !== undefined) f.subsetOf = subset;
  }
  return fields;
}

export interface ValidateResult {
  ok: boolean;
  issues: string[];
}

/**
 * 바꾸기 전 검증. value 가 undefined 면 그 범위에서 키를 지운다(아래 층 값으로 돌아간다).
 * 사용자: 바꾼 파일 전체가 스키마를 지나야 한다. 워크스페이스: narrow.ts 가 그 키를 거부하지 않아야 한다.
 */
export function validateSetting(scope: SettingScope, key: string, value: unknown, ctx: { userFile: string; projectRoot: string }): ValidateResult {
  try {
    if (scope === "user") {
      if (WORKSPACE_ONLY.includes(key)) return { ok: false, issues: [`${key} 는 워크스페이스 범위에만 있습니다`] };
      const raw = setPath(readUserRaw(ctx.userFile), key, value);
      parseSettings(mergeSettings(DEFAULT_SETTINGS, raw), "사용자 설정");
      return { ok: true, issues: [] };
    }
    const user = loadSettings(ctx.userFile).settings;
    const section = setPath(readWorkspaceSection(ctx.projectRoot), key, value);
    const result = applyWorkspace(user, section);
    const issues = result.rejected.filter((r) => r.key === key || key.startsWith(`${r.key}.`) || r.key.startsWith(`${key}.`)).map((r) => `${r.key}: ${r.reason}`);
    return { ok: issues.length === 0, issues };
  } catch (error) {
    if (error instanceof SettingsError) return { ok: false, issues: [...error.issues] };
    return { ok: false, issues: [error instanceof Error ? error.message : String(error)] };
  }
}

/** 사용자 설정 파일의 키 하나를 바꾼다(검증을 지나야 쓴다). 워크스페이스 파일은 확장이 VS Code 설정 API 로 쓴다(주석 보존) */
export function writeUserSetting(userFile: string, key: string, value: unknown): void {
  const check = validateSetting("user", key, value, { userFile, projectRoot: path.dirname(userFile) });
  if (!check.ok) throw new SettingsError("사용자 설정", check.issues);
  const raw = setPath(readUserRaw(userFile), key, value);
  mkdirSync(path.dirname(userFile), { recursive: true });
  writeFileSync(userFile, `${JSON.stringify(raw, null, 2)}\n`, "utf8");
}
