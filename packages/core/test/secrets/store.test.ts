import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { SettingsError, parseSettings, resolveModel } from "../../src/config/load.js";
import { createProvider } from "../../src/model/provider.js";
import { SecretError, SecretStore, dpapiCodec, plainCodec } from "../../src/secrets/store.js";

const TOKEN = "cag_test_token_0123456789abcdef";
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "codeagent-secrets-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("SecretStore", () => {
  it("저장·꺼내기·목록·지우기", () => {
    const store = new SecretStore(dir, plainCodec);
    expect(store.get("gw")).toBeUndefined();
    store.set("gw", TOKEN);
    expect(store.has("gw")).toBe(true);
    expect(store.get("gw")).toBe(TOKEN);
    expect(store.list()).toEqual(["gw"]);
    expect(store.remove("gw")).toBe(true);
    expect(store.remove("gw")).toBe(false);
    expect(store.list()).toEqual([]);
  });

  it("이름 규칙을 어기면 거부한다(경로 빠져나가기 방지)", () => {
    const store = new SecretStore(dir, plainCodec);
    expect(() => store.set("../x", TOKEN)).toThrow(SecretError);
    expect(() => store.get("A")).toThrow(SecretError);
  });

  it("빈 토큰은 저장하지 않는다", () => {
    expect(() => new SecretStore(dir, plainCodec).set("gw", "")).toThrow(SecretError);
  });

  it("다른 방식으로 저장된 파일은 다시 저장하라고 알린다", () => {
    new SecretStore(dir, plainCodec).set("gw", TOKEN);
    const other = new SecretStore(dir, { kind: "dpapi", protect: (b) => b, unprotect: (b) => b });
    expect(() => other.get("gw")).toThrow(/다시 저장/);
  });

  it.runIf(process.platform === "win32")("Windows DPAPI: 파일에 토큰 원문이 없고, 같은 사용자는 다시 읽는다", () => {
    const store = new SecretStore(dir, dpapiCodec());
    store.set("gw", TOKEN);
    const files = readdirSync(dir);
    expect(files).toEqual(["gw.secret"]);
    const raw = readFileSync(path.join(dir, "gw.secret"), "utf8");
    expect(raw).not.toContain(TOKEN);
    expect(raw).not.toContain(Buffer.from(TOKEN).toString("base64"));
    expect(JSON.parse(raw)).toMatchObject({ version: 1, codec: "dpapi" });
    expect(store.get("gw")).toBe(TOKEN);
  }, 30_000);
});

describe("createProvider 의 secret", () => {
  const base = parseSettings(DEFAULT_SETTINGS, "test");
  const withConnection = (extra: Record<string, unknown>) =>
    parseSettings(
      {
        ...DEFAULT_SETTINGS,
        models: [{ id: "gw", baseUrl: "http://127.0.0.1:1/v1", model: "gemma", profile: "gemma-small", external: false, ...extra }],
        defaultModel: "gw",
      },
      "test",
    );

  it("보관소의 토큰을 인증 키로 쓴다", () => {
    const settings = withConnection({ secret: "gw" });
    const provider = createProvider(resolveModel(settings), settings, {}, { readSecret: (n) => (n === "gw" ? TOKEN : undefined) });
    expect(provider.config.apiKey).toBe(TOKEN);
    expect(provider.secrets).toEqual([TOKEN]);
  });

  it("저장된 토큰이 없으면 login 을 안내한다", () => {
    const settings = withConnection({ secret: "gw" });
    expect(() => createProvider(resolveModel(settings), settings, {}, { readSecret: () => undefined })).toThrow(/codeagent login --model gw/);
  });

  it("apiKeyEnv 와 secret 을 함께 쓰면 설정 오류", () => {
    const settings = withConnection({ secret: "gw", apiKeyEnv: "GW_TOKEN" });
    expect(() => createProvider(resolveModel(settings), settings, { GW_TOKEN: "x" }, { readSecret: () => TOKEN })).toThrow(SettingsError);
  });

  it("secret 이 없는 연결은 보관소를 열지 않는다", () => {
    const provider = createProvider(resolveModel(base), base, {}, {
      readSecret: () => {
        throw new Error("열면 안 된다");
      },
    });
    expect(provider.config.apiKey).toBeUndefined();
  });
});
