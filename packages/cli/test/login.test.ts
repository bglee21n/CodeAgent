import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { TokenStore, parseConfig, startGateway, type Gateway } from "@codeagent/gateway";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { delta, sse, startFakeServer, type FakeServer } from "../../core/test/helpers/fake-server.js";
import { run } from "../src/main.js";

let home: string;
let project: string;
let saved: string | undefined;
let upstream: FakeServer | undefined;
let gateway: Gateway | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-login-"));
  project = path.join(home, "project");
  mkdirSync(project);
  writeFileSync(path.join(project, "a.txt"), "hello\n");
  saved = process.env["CODEAGENT_HOME"];
  process.env["CODEAGENT_HOME"] = home;
});

afterEach(async () => {
  await gateway?.close();
  await upstream?.close();
  gateway = undefined;
  upstream = undefined;
  if (saved === undefined) delete process.env["CODEAGENT_HOME"];
  else process.env["CODEAGENT_HOME"] = saved;
  rmSync(home, { recursive: true, force: true });
});

function writeSettings(baseUrl: string, extra: Record<string, unknown> = { secret: "team-gw" }): void {
  mkdirSync(path.join(home, "config"), { recursive: true });
  writeFileSync(
    path.join(home, "config", "settings.json"),
    JSON.stringify({
      models: [{ id: "gw-gemma", baseUrl, model: "gemma", profile: "gemma-small", external: false, ...extra }],
      defaultModel: "gw-gemma",
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    }),
  );
}

async function cli(args: string[], secret = "", answers: string[] = []): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => out.push(l) }, {
    asker: { question: () => Promise.resolve(answers.shift() ?? "") },
    askSecret: () => Promise.resolve(secret),
  });
  return { code, out: out.join("\n") };
}

async function startAll(...handlers: Parameters<typeof startFakeServer>): Promise<{ gw: Gateway; token: string }> {
  upstream = await startFakeServer(...handlers);
  const gwDir = path.join(home, "gateway");
  mkdirSync(gwDir);
  const loaded = parseConfig({ listen: { host: "127.0.0.1", port: 0 }, upstream: { baseUrl: upstream.url } }, path.join(gwDir, "gateway.json"));
  const token = new TokenStore(loaded.tokensFile).add("kim");
  gateway = await startGateway(loaded);
  return { gw: gateway, token };
}

function filesUnder(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    const full = path.join(root, name);
    return statSync(full).isDirectory() ? filesUnder(full) : [full];
  });
}

describe("codeagent login · queue", () => {
  it("secret 이 없는 연결은 설정 방법을 알려 준다", async () => {
    writeSettings("http://127.0.0.1:1/v1", {});
    const result = await cli(["login"], "cag_x");
    expect(result.code).toBe(2);
    expect(result.out).toContain('"secret": "gw-gemma"');
  });

  it("빈 입력이면 저장하지 않는다", async () => {
    writeSettings("http://127.0.0.1:1/v1");
    const result = await cli(["login"], "");
    expect(result.code).toBe(1);
    expect(result.out).toContain("저장하지 않음");
  });

  it.runIf(process.platform === "win32")("login --tool: 등록 도구(http)의 secret 이름으로 보관하고 logout 으로 지운다", async () => {
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(
      path.join(home, "config", "settings.json"),
      JSON.stringify({
        tools: {
          registered: [
            { name: "lookup", description: "사내 조회", grade: "network", run: { kind: "http", url: "http://intra.local/x", secret: "intra-api" } },
            { name: "local", description: "명령", grade: "read", run: { kind: "command", executable: "x.exe", args: [] } },
          ],
        },
      }),
    );
    expect((await cli(["login", "--tool", "nope"], "t")).code).toBe(2);
    expect((await cli(["login", "--tool", "local"], "t")).out).toContain("토큰을 쓰지 않습니다");
    expect((await cli(["login", "--tool", "lookup", "--model", "x"], "t")).code).toBe(2);
    const saved = await cli(["login", "--tool", "lookup"], "tool-token-xyz");
    expect(saved).toMatchObject({ code: 0 });
    expect(saved.out).toContain("저장했습니다: intra-api");
    expect(filesUnder(home).some((f) => f.includes("intra-api"))).toBe(true);
    expect(filesUnder(home).every((f) => !readFileSync(f, "latin1").includes("tool-token-xyz"))).toBe(true);
    expect((await cli(["logout", "--tool", "lookup"])).out).toContain("토큰을 지웠습니다: intra-api");
  });

  it.runIf(process.platform === "win32")("login --secret: 설정이 쓰는 비밀값 이름(MCP secretEnv)만 받는다", async () => {
    mkdirSync(path.join(home, "config"), { recursive: true });
    writeFileSync(
      path.join(home, "config", "settings.json"),
      JSON.stringify({ mcp: { servers: [{ id: "issues", command: "srv.exe", secretEnv: { ISSUE_TOKEN: "issue-token" } }], disabled: [] } }),
    );
    const unknown = await cli(["login", "--secret", "other"], "t");
    expect(unknown.code).toBe(2);
    expect(unknown.out).toContain("쓰는 이름: issue-token");
    expect((await cli(["login", "--secret", "issue-token", "--tool", "x"], "t")).code).toBe(2);
    const saved = await cli(["login", "--secret", "issue-token"], "mcp-token-abc");
    expect(saved).toMatchObject({ code: 0 });
    expect(filesUnder(home).every((f) => !readFileSync(f, "latin1").includes("mcp-token-abc"))).toBe(true);
    expect((await cli(["logout", "--secret", "issue-token"])).out).toContain("토큰을 지웠습니다: issue-token");
  });

  it("queue 는 게이트웨이가 아닌 연결을 알려 준다", async () => {
    upstream = await startFakeServer(sse(delta({ content: "x" }, "stop"))); // GET 은 404(Ollama 처럼)
    writeSettings(upstream.url, {});
    const result = await cli(["queue"]);
    expect(result.code).toBe(1);
    expect(result.out).toContain("게이트웨이가 아닙니다");
  });

  it.runIf(process.platform === "win32")(
    "login → queue → run(게이트웨이 경유) → logout, 토큰은 어떤 파일·출력에도 없다",
    async () => {
      const { gw, token } = await startAll(
        sse(delta({ content: "1. a.txt 를 읽는다" }, "stop")),
        sse(delta({ content: `끝났습니다. (참고: 토큰 ${"cag_"}…)` }, "stop")),
      );
      writeSettings(`${gw.url}/v1`);

      const login = await cli(["login"], token);
      expect(login.code).toBe(0);
      expect(login.out).toContain("저장했습니다: team-gw (Windows DPAPI");
      expect(login.out).toContain("사용자 kim");

      const queue = await cli(["queue"]);
      expect(queue.code).toBe(0);
      expect(queue.out).toContain("처리 중 0/4, 대기 0건");

      const result = await cli(["run", "a.txt 를 읽어 봐", "--project", project, "--mode", "auto"], "", ["y"]);
      expect(result.code).toBe(0);
      // 게이트웨이는 사용자 토큰을 상류로 넘기지 않는다
      expect(upstream?.requests.map((r) => r.headers["authorization"])).toEqual([undefined, undefined]);

      const all = [login.out, queue.out, result.out, ...filesUnder(home).map((f) => readFileSync(f, "latin1") + readFileSync(f, "utf8"))];
      for (const text of all) expect(text).not.toContain(token);

      const logout = await cli(["logout"]);
      expect(logout.out).toContain("토큰을 지웠습니다: team-gw");
      const after = await cli(["queue"]);
      expect(after.code).toBe(2);
      expect(after.out).toContain("codeagent login --model gw-gemma");
    },
    60_000,
  );

  it.runIf(process.platform === "win32")("틀린 토큰이면 login 이 거부를 알린다", async () => {
    const { gw } = await startAll(sse(delta({ content: "x" }, "stop")));
    writeSettings(`${gw.url}/v1`);
    const result = await cli(["login"], "cag_wrong_token_value");
    expect(result.code).toBe(1);
    expect(result.out).toContain("토큰이 거부됐습니다(HTTP 401)");
  }, 30_000);
});
