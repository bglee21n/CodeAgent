import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

function writeSettings(baseUrl: string): void {
  mkdirSync(path.join(home, "config"), { recursive: true });
  writeFileSync(
    path.join(home, "config", "settings.json"),
    JSON.stringify({
      models: [{ id: "local-gemma", baseUrl, model: "fake", profile: "gemma-small", external: false }],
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

  it("잘못된 옵션은 종료 코드 2", async () => {
    expect((await check(["--mode", "xml"])).code).toBe(2);
    expect((await check(["--reasoning", "max"])).code).toBe(2);
    expect((await check(["--speed", "1"])).code).toBe(2);
  });
});
