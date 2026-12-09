import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SettingsError, loadSettings } from "../../src/config/load.js";
import { addModelConnection, removeModelConnection } from "../../src/config/models.js";

let home: string;
let file: string;
beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-models-"));
  file = path.join(home, "settings.json");
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

describe("모델 연결 등록(M34)", () => {
  it("기본은 외부·보관소 이름 = id·API 형식의 기본 프로필. 키 값은 설정에 없다", () => {
    const c = addModelConnection(file, { id: "claude", api: "anthropic", baseUrl: "https://api.example.com/v1", model: "claude-x" });
    expect(c).toMatchObject({ id: "claude", api: "anthropic", profile: "commercial-anthropic", external: true, secret: "claude" });
    const o = addModelConnection(file, { id: "gpt", api: "openai", baseUrl: "https://api.example.org/v1", model: "gpt-x", apiKeyEnv: "OPENAI_KEY" });
    expect(o).toMatchObject({ profile: "commercial", apiKeyEnv: "OPENAI_KEY" });
    expect(o.secret).toBeUndefined();
    const local = addModelConnection(file, { id: "lab", api: "openai", baseUrl: "http://10.0.0.5:8000/v1", model: "qwen", external: false, noKey: true });
    expect(local.secret).toBeUndefined();
    const settings = loadSettings(file).settings;
    expect(settings.models.map((m) => m.id)).toEqual(["local-gemma", "claude", "gpt", "lab"]);
    expect(readFileSync(file, "utf8")).not.toMatch(/key-|sk-/);
  });

  it("같은 id·잘못된 주소·없는 프로필은 거부하고 파일을 바꾸지 않는다", () => {
    addModelConnection(file, { id: "claude", api: "anthropic", baseUrl: "https://api.example.com/v1", model: "claude-x" });
    const before = readFileSync(file, "utf8");
    expect(() => addModelConnection(file, { id: "claude", api: "openai", baseUrl: "https://x.example/v1", model: "m" })).toThrow(SettingsError);
    expect(() => addModelConnection(file, { id: "bad", api: "openai", baseUrl: "ftp://x", model: "m" })).toThrow(SettingsError);
    expect(() => addModelConnection(file, { id: "nop", api: "openai", baseUrl: "https://x.example/v1", model: "m", profile: "없음" })).toThrow(/없는 프로필/);
    expect(readFileSync(file, "utf8")).toBe(before);
  });

  it("지우면 기본 모델을 남은 첫 모델로 옮기고, 마지막 하나는 지울 수 없다", () => {
    addModelConnection(file, { id: "claude", api: "anthropic", baseUrl: "https://api.example.com/v1", model: "claude-x" });
    const r0 = removeModelConnection(file, "local-gemma");
    expect(r0.defaultModel).toBe("claude");
    expect(loadSettings(file).settings.defaultModel).toBe("claude");
    expect(() => removeModelConnection(file, "claude")).toThrow(/마지막 모델/);
    expect(() => removeModelConnection(file, "없음")).toThrow(/없는 모델/);
  });
});

describe("계획 모델 설정(M36)", () => {
  it("routing.plan 은 models 에 있어야 하고, 워크스페이스는 바꿀 수 없으며, 그 모델을 지우면 같이 지운다", async () => {
    const { parseSettings } = await import("../../src/config/load.js");
    const { DEFAULT_SETTINGS } = await import("../../src/config/defaults.js");
    const { applyWorkspace } = await import("../../src/config/narrow.js");
    expect(() => parseSettings({ ...DEFAULT_SETTINGS, routing: { plan: "없음" } }, "test")).toThrow(/routing/);
    const ok = parseSettings({ ...DEFAULT_SETTINGS, routing: { plan: "local-gemma" } }, "test");
    expect(ok.routing.plan).toBe("local-gemma");
    expect(applyWorkspace(ok, { routing: { plan: "local-gemma" } }).rejected.map((r) => r.key)).toEqual(["routing"]);
    addModelConnection(file, { id: "claude", api: "anthropic", baseUrl: "https://api.example.com/v1", model: "claude-x" });
    const { writeUserSetting } = await import("../../src/config/editor.js");
    writeUserSetting(file, "routing.plan", "claude");
    removeModelConnection(file, "claude");
    expect(loadSettings(file).settings.routing.plan).toBeUndefined();
  });
});
