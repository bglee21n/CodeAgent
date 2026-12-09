import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/main.js";

const FIXTURE = path.resolve(import.meta.dirname, "../../core/test/fixtures/mcp-server.mjs");
let home: string;
let saved: string | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-mcp-cli-"));
  saved = process.env["CODEAGENT_HOME"];
  process.env["CODEAGENT_HOME"] = home;
});

afterEach(async () => {
  if (saved === undefined) delete process.env["CODEAGENT_HOME"];
  else process.env["CODEAGENT_HOME"] = saved;
  // 서버 프로세스가 Job 도우미를 놓을 때까지 잠깐 기다린다
  for (let i = 0; i < 20; i++) {
    try {
      rmSync(home, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
});

function writeServers(servers: unknown[]): void {
  mkdirSync(path.join(home, "config"), { recursive: true });
  writeFileSync(path.join(home, "config", "settings.json"), JSON.stringify({ mcp: { servers, disabled: [] } }));
}

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => out.push(l) });
  return { code, out: out.join("\n") };
}

describe.runIf(process.platform === "win32")("codeagent mcp", () => {
  it("list: 서버별 도구·등급, 서버의 읽기 전용 신고는 믿지 않는다고 표시", async () => {
    writeServers([{ id: "fake", command: process.execPath, args: [FIXTURE], grades: { whoami: "read" } }]);
    const r = await cli(["mcp", "list"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("- fake: 도구 6개");
    expect(r.out).toContain("fake__echo  등급 exec (서버 신고: 읽기 전용 — 믿지 않음)");
    expect(r.out).toContain("fake__whoami  등급 read");
  }, 60000);

  it("test: 없는 서버는 2, 시작 실패는 1", async () => {
    writeServers([{ id: "broken", command: process.execPath, args: [FIXTURE], env: { FAKE_MCP_MODE: "bad_version" } }]);
    expect((await cli(["mcp", "test", "nope"])).code).toBe(2);
    const r = await cli(["mcp", "test", "broken"]);
    expect(r.code).toBe(1);
    expect(r.out).toContain("지원하지 않는 MCP 규약 버전");
  }, 60000);

  it("서버가 없으면 알린다", async () => {
    writeServers([]);
    expect((await cli(["mcp", "list"])).out).toContain("등록한 MCP 서버가 없습니다");
  });
});
