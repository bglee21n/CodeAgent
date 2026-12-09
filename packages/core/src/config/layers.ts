/**
 * 설정 층(PRD 7.6, 2단계 계획 M10): 기본값 → 사용자 → 워크스페이스.
 * 사용자 파일은 기본값 위에 합치고(1단계 규칙), 워크스페이스는 narrow.ts 규칙으로만 얹는다.
 * 신뢰하지 않은 폴더는 워크스페이스 설정을 읽지 않는다.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { parseJsonc } from "../vcs/exec.js";
import { applyCommercialPolicy, type CommercialAccess } from "./commercial.js";
import { loadSettings } from "./load.js";
import { applyWorkspace, workspaceSection, type Rejection } from "./narrow.js";
import type { Settings } from "./schema.js";

export type SettingsLayer = "default" | "user" | "workspace";

export interface WorkspaceLayerInfo {
  file: string;
  /** 파일에 codeagent 설정이 있었는지 */
  present: boolean;
  /** 신뢰하지 않아 읽지 않았는지 */
  skipped: boolean;
  applied: string[];
  rejected: Rejection[];
  /** 파일을 읽거나 해석하지 못한 이유(이때는 워크스페이스 층 없이 간다) */
  error?: string;
}

export interface EffectiveSettings {
  settings: Settings;
  userFile: string;
  /** 사용자 파일이 있었는지 */
  userPresent: boolean;
  /** 사용자 파일이 바꾼 키(점으로 이은 경로) */
  userKeys: string[];
  workspace?: WorkspaceLayerInfo;
  /** 상용 모델 허용 정책(5단계 M32). 프로젝트가 있을 때만 — 걸러 낸 외부 모델과 그 이유 */
  commercial?: { blocked: string[]; access: CommercialAccess };
}

export interface LoadLayersOptions {
  userFile: string;
  /** 없으면 워크스페이스 층 없음(평가·프로젝트 밖 명령) */
  projectRoot?: string;
  trusted: boolean;
}

/** VS Code 와 같은 워크스페이스 설정 파일 */
export function workspaceSettingsFile(projectRoot: string): string {
  return path.join(projectRoot, ".vscode", "settings.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 객체의 잎 경로들(배열은 잎으로 본다) */
export function leafKeys(value: unknown, prefix = ""): string[] {
  if (!isRecord(value)) return prefix === "" ? [] : [prefix];
  const keys = Object.entries(value).flatMap(([k, v]) => leafKeys(v, prefix === "" ? k : `${prefix}.${k}`));
  return keys.length === 0 && prefix !== "" ? [prefix] : keys;
}

function readUserRaw(file: string): unknown {
  try {
    const text = readFileSync(file, "utf8");
    return JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch {
    return undefined;
  }
}

export function loadLayers(options: LoadLayersOptions): EffectiveSettings {
  const user = loadSettings(options.userFile);
  const result: EffectiveSettings = {
    settings: user.settings,
    userFile: options.userFile,
    userPresent: user.file !== undefined,
    userKeys: user.file === undefined ? [] : leafKeys(readUserRaw(options.userFile)),
  };
  if (options.projectRoot === undefined) return result;

  const layer = workspaceLayer(user.settings, options.projectRoot, options.trusted);
  result.workspace = layer.info;
  // 워크스페이스가 끈 값(commercial.enabled)까지 본 뒤 외부 모델을 거른다
  const policy = applyCommercialPolicy(layer.settings, { projectRoot: options.projectRoot, trusted: options.trusted });
  result.settings = policy.settings;
  result.commercial = { blocked: policy.blocked, access: policy.access };
  return result;
}

/** 사용자 범위 유효 설정 위에 프로젝트의 워크스페이스 설정을 얹는다(평가도 같은 함수를 쓴다) */
export function workspaceLayer(user: Settings, projectRoot: string, trusted: boolean): { settings: Settings; info: WorkspaceLayerInfo } {
  const file = workspaceSettingsFile(projectRoot);
  const info: WorkspaceLayerInfo = { file, present: false, skipped: !trusted, applied: [], rejected: [] };
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") info.error = `읽을 수 없습니다: ${(error as Error).message}`;
    return { settings: user, info };
  }
  let section: Record<string, unknown> | undefined;
  try {
    section = workspaceSection(parseJsonc(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
  } catch (error) {
    info.error = `JSON 형식이 아닙니다: ${(error as Error).message}`;
    return { settings: user, info };
  }
  if (section === undefined) return { settings: user, info };
  info.present = true;
  if (!trusted) return { settings: user, info };
  const applied = applyWorkspace(user, section);
  info.applied = applied.applied;
  info.rejected = applied.rejected;
  return { settings: applied.settings, info };
}

/** 키 하나가 어느 층에서 왔는지(가장 긴 접두어가 맞는 층) */
export function sourceOf(effective: EffectiveSettings, key: string): SettingsLayer {
  const under = (keys: readonly string[]): boolean =>
    keys.some((k) => k === key || key.startsWith(`${k}.`) || k.startsWith(`${key}.`));
  if (effective.workspace !== undefined && under(effective.workspace.applied)) return "workspace";
  if (under(effective.userKeys)) return "user";
  return "default";
}
