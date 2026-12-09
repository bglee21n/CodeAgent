import { readFileSync } from "node:fs";
import { DEFAULT_SETTINGS } from "./defaults.js";
import { SettingsSchema, type ModelConnection, type ModelProfile, type Settings } from "./schema.js";

export class SettingsError extends Error {
  constructor(
    readonly source: string,
    readonly issues: readonly string[],
  ) {
    super(`설정 오류 (${source}):\n${issues.map((i) => `  - ${i}`).join("\n")}`);
    this.name = "SettingsError";
  }
}

/** 키별로 합치는 묶음. 나머지 최상위 키는 통째로 바꾼다(models 는 목록이라 통째로). */
const MERGED_BY_KEY = new Set(["profiles", "languages", "files", "timeouts", "retry", "shell", "policy", "checkpoint", "vcs", "agentsMd", "tools", "mcp", "lsp", "commercial", "routing"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function mergeSettings(base: unknown, override: unknown): unknown {
  if (!isRecord(base) || !isRecord(override)) return override;
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const current = merged[key];
    merged[key] = MERGED_BY_KEY.has(key) && isRecord(current) && isRecord(value) ? { ...current, ...value } : value;
  }
  return merged;
}

export function parseSettings(raw: unknown, source: string): Settings {
  const result = SettingsSchema.safeParse(raw);
  if (result.success) return result.data;
  const issues = result.error.issues.map((issue) => {
    const where = issue.path.length > 0 ? issue.path.join(".") : "(최상위)";
    return `${where}: ${issue.message}`;
  });
  throw new SettingsError(source, issues);
}

export interface LoadedSettings {
  settings: Settings;
  /** 설정 파일을 읽었으면 그 경로, 없어서 기본값만 썼으면 undefined */
  file: string | undefined;
}

/** 설정 파일이 없으면 기본값을 쓴다. 있으면 기본값 위에 합친 뒤 검증한다. */
export function loadSettings(file: string): LoadedSettings {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { settings: parseSettings(DEFAULT_SETTINGS, "기본값"), file: undefined };
    }
    throw new SettingsError(file, [`읽을 수 없습니다: ${(error as Error).message}`]);
  }
  let user: unknown;
  try {
    user = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  } catch (error) {
    throw new SettingsError(file, [`JSON 형식이 아닙니다: ${(error as Error).message}`]);
  }
  return { settings: parseSettings(mergeSettings(DEFAULT_SETTINGS, user), file), file };
}

export interface ResolvedModel {
  connection: ModelConnection;
  profile: ModelProfile;
}

export function resolveModel(settings: Settings, id: string = settings.defaultModel): ResolvedModel {
  const connection = settings.models.find((m) => m.id === id);
  if (connection === undefined) {
    throw new SettingsError("모델 선택", [`없는 모델: ${id} (있는 모델: ${settings.models.map((m) => m.id).join(", ")})`]);
  }
  const profile = settings.profiles[connection.profile];
  if (profile === undefined) throw new SettingsError("모델 선택", [`없는 프로필: ${connection.profile}`]);
  return { connection, profile };
}
