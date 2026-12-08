import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TokenStore, parseConfig, startGateway } from "@codeagent/gateway";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { delta, sse, startFakeServer, type FakeServer } from "../../core/test/helpers/fake-server.js";
import { run } from "../src/main.js";

let home: string;
let saved: string | undefined;
let server: FakeServer | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-check-"));
  saved = process.env["CODEAGENT_HOME"];
  process.env["CODEAGENT_HOME"] = home;
});

afterEach(async () => {
  await server?.close();
  server = undefined;
  if (saved === undefined) delete process.env["CODEAGENT_HOME"];
  else process.env["CODEAGENT_HOME"] = saved;
  rmSync(home, { recursive: true, force: true });
});

function writeSettings(baseUrl: string, extra: Record<string, unknown> = {}): void {
  mkdirSync(path.join(home, "config"), { recursive: true });
  writeFileSync(
    path.join(home, "config", "settings.json"),
    JSON.stringify({
      models: [{ id: "local-gemma", baseUrl, model: "fake", profile: "gemma-small", external: false, ...extra }],
      retry: { attempts: 2, baseDelayMs: 0, maxDelayMs: 0 },
    }),
  );
}

async function check(args: string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await run(["model", "check", ...args], { out: (l) => out.push(l), err: (l) => out.push(l) });
  return { code, out: out.join("\n") };
}

describe("codeagent model check", () => {
  it("스트리밍·native·json_text 를 모두 확인하면 종료 코드 0", async () => {
    server = await startFakeServer(
      sse(delta({ content: "준비됨" }, "stop")),
      sse(delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "add", arguments: '{"a":2,"b":3}' } }] }, "tool_calls")),
      sse(delta({ content: "결과는 5입니다." }, "stop")),
      sse(delta({ content: '{"tool":"add","arguments":{"a":2,"b":3}}' }, "stop")),
      sse(delta({ content: '{"answer":"5"}' }, "stop")),
    );
    writeSettings(server.url);
    const result = await check([]);
    expect(result.out).toContain("모두 통과");
    expect(result.code).toBe(0);
    expect(server.requests).toHaveLength(5);
  });

  it("서버가 꺼져 있으면 재시도를 보여 주고 종료 코드 1", async () => {
    server = await startFakeServer(sse());
    const url = server.url;
    await server.close();
    server = undefined;
    writeSettings(url);
    const result = await check(["--mode", "native"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("재시도 1회");
    expect(result.out).toContain("실패: network");
  });

  it("게이트웨이를 알아보고 인증·사용량을 확인한다, 틀린 토큰이면 바로 실패", async () => {
    server = await startFakeServer(sse(delta({ content: "준비됨" }, "stop"), { choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }));
    const loaded = parseConfig({ listen: { host: "127.0.0.1", port: 0 }, upstream: { baseUrl: server.url } }, path.join(home, "gateway.json"));
    const token = new TokenStore(loaded.tokensFile).add("kim");
    const gw = await startGateway(loaded);
    try {
      writeSettings(`${gw.url}/v1`, { apiKeyEnv: "CODEAGENT_TEST_GW_TOKEN" });
      process.env["CODEAGENT_TEST_GW_TOKEN"] = token;
      const ok = await check(["--mode", "native"]);
      expect(ok.out).toContain("게이트웨이: 인증 통과");
      expect(ok.out).toContain("사용자 kim — 처리 중 0/4, 대기 0건");
      expect(ok.out).toContain("게이트웨이: 사용량 반영 확인, 순번 주석 없음(기다리지 않았음)");
      expect(ok.out).not.toContain(token);

      process.env["CODEAGENT_TEST_GW_TOKEN"] = "cag_wrong";
      const bad = await check(["--mode", "native"]);
      expect(bad.code).toBe(1);
      expect(bad.out).toContain("게이트웨이 인증 실패(HTTP 401)");
    } finally {
      delete process.env["CODEAGENT_TEST_GW_TOKEN"];
      await gw.close();
    }
  });

  it("잘못된 옵션은 종료 코드 2", async () => {
    expect((await check(["--mode", "xml"])).code).toBe(2);
    expect((await check(["--reasoning", "max"])).code).toBe(2);
    expect((await check(["--speed", "1"])).code).toBe(2);
  });
});
