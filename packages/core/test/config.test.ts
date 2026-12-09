import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../src/config/defaults.js";
import { SettingsError, loadSettings, mergeSettings, parseSettings, resolveModel } from "../src/config/load.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "codeagent-config-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function issuesOf(fn: () => unknown): string[] {
  try {
    fn();
  } catch (error) {
    if (error instanceof SettingsError) return [...error.issues];
    throw error;
  }
  throw new Error("SettingsError 가 나지 않았다");
}

describe("기본값", () => {
  it("스키마를 통과하고 기본 모델은 로컬 Ollama gemma4:e4b 다", () => {
    const settings = parseSettings(DEFAULT_SETTINGS, "기본값");
    const { connection, profile } = resolveModel(settings);
    expect(connection).toMatchObject({ baseUrl: "http://localhost:11434/v1", model: "gemma4:e4b", external: false });
    expect(profile.toolCallMode).toBe("native");
    expect(Object.keys(settings.languages)).toEqual(
      expect.arrayContaining(["node", "python", "java-maven", "java-gradle", "php", "nexacro", "html"]),
    );
  });
});

describe("mergeSettings", () => {
  it("profiles·languages 는 키별로 합치고, models 는 통째로 바꾼다", () => {
    const merged = mergeSettings(DEFAULT_SETTINGS, {
      defaultModel: "server",
      models: [{ id: "server", baseUrl: "https://model.internal/v1", model: "qwen4", profile: "qwen-large", external: false }],
      profiles: { extra: DEFAULT_SETTINGS.profiles["gemma-small"] },
    }) as typeof DEFAULT_SETTINGS & { profiles: Record<string, unknown> };
    const settings = parseSettings(merged, "test");
    expect(settings.models.map((m) => m.id)).toEqual(["server"]);
    expect(Object.keys(settings.profiles).sort()).toEqual(["commercial", "commercial-anthropic", "extra", "gemma-small", "qwen-large"]);
  });
});

describe("parseSettings 오류", () => {
  it("모르는 키, 없는 기본 모델, 없는 프로필을 경로와 함께 알린다", () => {
    const issues = issuesOf(() =>
      parseSettings(
        mergeSettings(DEFAULT_SETTINGS, {
          defaultModel: "nope",
          models: [{ id: "a", baseUrl: "http://x/v1", model: "m", profile: "missing", external: false, typo: 1 }],
        }),
        "test",
      ),
    );
    expect(issues.join("\n")).toContain("models.0");
    expect(issues.join("\n")).toContain("typo");
  });

  it("없는 프로필과 없는 기본 모델", () => {
    const issues = issuesOf(() =>
      parseSettings(
        mergeSettings(DEFAULT_SETTINGS, {
          defaultModel: "nope",
          models: [{ id: "a", baseUrl: "http://x/v1", model: "m", profile: "missing", external: false }],
        }),
        "test",
      ),
    );
    expect(issues).toEqual(
      expect.arrayContaining([expect.stringContaining("models.0.profile: 없는 프로필: missing"), expect.stringContaining("defaultModel")]),
    );
  });

  it("기본 추론 강도가 levels 에 없으면 오류", () => {
    const issues = issuesOf(() =>
      parseSettings(
        mergeSettings(DEFAULT_SETTINGS, {
          profiles: { "gemma-small": { ...DEFAULT_SETTINGS.profiles["gemma-small"], reasoning: { default: "high", levels: { off: {} } } } },
        }),
        "test",
      ),
    );
    expect(issues).toEqual([expect.stringContaining("profiles.gemma-small.reasoning.default")]);
  });

  it("http(s) 가 아닌 주소는 거부한다", () => {
    const issues = issuesOf(() =>
      parseSettings(
        mergeSettings(DEFAULT_SETTINGS, {
          models: [{ id: "local-gemma", baseUrl: "file:///etc", model: "m", profile: "gemma-small", external: false }],
        }),
        "test",
      ),
    );
    expect(issues).toEqual([expect.stringContaining("models.0.baseUrl")]);
  });
});

describe("loadSettings", () => {
  it("파일이 없으면 기본값", () => {
    const loaded = loadSettings(path.join(dir, "없음.json"));
    expect(loaded.file).toBeUndefined();
    expect(loaded.settings.defaultModel).toBe("local-gemma");
  });

  it("BOM 이 있는 파일도 읽고 기본값 위에 합친다", () => {
    const file = path.join(dir, "settings.json");
    writeFileSync(file, `${String.fromCharCode(0xfeff)}${JSON.stringify({ retry: { attempts: 5, baseDelayMs: 0, maxDelayMs: 0 } })}`, "utf8");
    const loaded = loadSettings(file);
    expect(loaded.file).toBe(file);
    expect(loaded.settings.retry.attempts).toBe(5);
    expect(loaded.settings.models[0]?.model).toBe("gemma4:e4b");
  });

  it("JSON 이 깨졌으면 파일 경로를 담은 SettingsError", () => {
    const file = path.join(dir, "settings.json");
    writeFileSync(file, "{ 깨짐", "utf8");
    expect(() => loadSettings(file)).toThrow(SettingsError);
    expect(() => loadSettings(file)).toThrow(file);
  });
});

describe("resolveModel", () => {
  it("없는 모델 id 는 있는 모델 목록과 함께 알린다", () => {
    const settings = parseSettings(DEFAULT_SETTINGS, "test");
    expect(() => resolveModel(settings, "qwen")).toThrow("local-gemma");
  });
});
