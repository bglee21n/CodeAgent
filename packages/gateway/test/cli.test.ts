import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { gatewayMain } from "../src/cli.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "gw-cli-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function cli(args: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await gatewayMain(args, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

describe("codeagent-gateway", () => {
  it("config example → check → token add·list·revoke, 토큰은 한 번만 보여 주고 파일에는 해시만", async () => {
    const config = path.join(dir, "gateway.json");
    expect((await cli(["config", "example", config])).code).toBe(0);
    expect((await cli(["config", "example", config])).code).toBe(1);
    const check = await cli(["config", "check", "--config", config]);
    expect(check.code).toBe(0);
    expect(check.out.join("\n")).toContain(path.join(dir, "tokens.json"));

    const added = await cli(["token", "add", "kim", "--config", config]);
    expect(added.code).toBe(0);
    const token = added.out[1] ?? "";
    expect(token).toMatch(/^cag_[\w-]{43}$/);
    expect(readFileSync(path.join(dir, "tokens.json"), "utf8")).not.toContain(token);

    const list = await cli(["token", "list", "--config", config]);
    expect(list.out.join("\n")).toMatch(/^kim {2}\d{4}-/);
    expect(list.out.join("\n")).not.toContain(token);
    expect((await cli(["token", "revoke", "kim", "--config", config])).code).toBe(0);
    expect((await cli(["token", "revoke", "kim", "--config", config])).code).toBe(1);
    expect((await cli(["token", "list", "--config", config])).out).toEqual(["발급한 토큰이 없습니다."]);
  });

  it("serve 는 멈출 때까지 돌고, 잘못된 설정·사용법은 오류", async () => {
    const config = path.join(dir, "gateway.json");
    writeFileSync(config, JSON.stringify({ listen: { port: 0 }, upstream: { baseUrl: "http://127.0.0.1:9/v1" } }));
    const ac = new AbortController();
    const out: string[] = [];
    const serving = gatewayMain(["serve", "--config", config], { out: (l) => out.push(l), err: (l) => out.push(l) }, ac.signal);
    while (!out.some((l) => l.startsWith("게이트웨이 실행"))) await new Promise((r) => setTimeout(r, 10));
    expect(out.join("\n")).toContain("발급한 토큰이 없습니다");
    ac.abort();
    expect(await serving).toBe(0);
    expect(existsSync(path.join(dir, "logs"))).toBe(true);

    writeFileSync(config, JSON.stringify({ upstream: { baseUrl: "not a url" }, extra: 1 }));
    const bad = await cli(["config", "check", "--config", config]);
    expect(bad.code).toBe(1);
    expect(bad.err.join("\n")).toContain("upstream.baseUrl");
    expect((await cli(["token"])).code).toBe(2);
    expect((await cli(["nope"])).code).toBe(2);
  });
});
