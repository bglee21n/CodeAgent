import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeServer, type FakeRequest, type FakeServer } from "../../core/test/helpers/fake-server.js";
import { filler, parseSize } from "../src/bench.js";
import { run } from "../src/main.js";

let home: string;
let saved: string | undefined;
let server: FakeServer | undefined;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-qwen-"));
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
      models: [{ id: "qwen", baseUrl, model: "qwen4-35b-a3b-fp8", profile: "qwen-large", external: false }],
      defaultModel: "qwen",
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    }),
  );
}

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => out.push(l) });
  return { code, out: out.join("\n") };
}

interface VllmBehavior {
  /** 이 강도 값을 받으면 400 */
  reject?: string;
  /** 강도를 무시하고 늘 같은 추론 */
  ignoreEffort?: boolean;
  /** 캐시 토큰을 알린다 */
  reportCache?: boolean;
  /** 강도가 바뀌면 캐시가 깨진다 */
  cachePerEffort?: boolean;
}

/** vLLM(OpenAI 호환)을 흉내 낸다: 마지막 사용자 말로 답을 고르고 usage 조각을 보낸다 */
function fakeVllm(b: VllmBehavior): (res: ServerResponse, req: FakeRequest) => void {
  const seen = new Set<string>();
  return (res, req) => {
    const body = req.body as { messages: Array<{ role: string; content: string }>; reasoning_effort?: string; tools?: unknown[] };
    const effort = body.reasoning_effort ?? "";
    if (b.reject !== undefined && effort === b.reject) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `unsupported reasoning_effort ${effort}` } }));
      return;
    }
    const last = body.messages.filter((m) => m.role === "user").at(-1)?.content ?? "";
    const toolResult = body.messages.at(-1)?.role === "tool";
    const system = body.messages.find((m) => m.role === "system")?.content ?? "";
    const prompt = Math.ceil(body.messages.reduce((n, m) => n + m.content.length, 0) / 4);
    const cacheKey = b.cachePerEffort === true ? `${effort}|${system}` : system;
    const cached = system.length > 1000 && seen.has(cacheKey) ? Math.floor(system.length / 4) : 0;
    seen.add(cacheKey);
    const reasoning = effort === "none" ? "" : "생각".repeat(b.ignoreEffort === true ? 10 : ({ low: 5, medium: 20, high: 60 } as Record<string, number>)[effort] ?? 10);
    let chunks: Array<Record<string, unknown>>;
    if (body.tools !== undefined && !toolResult) {
      chunks = [{ tool_calls: [{ index: 0, id: "c1", function: { name: "add", arguments: '{"a":2,"b":3}' } }] }];
    } else {
      const text = toolResult ? "결과는 5입니다." : last.includes("17 × 23") ? "391" : last.includes("300까지") ? Array.from({ length: 300 }, (_, i) => i + 1).join(" ") : last.includes("확인") ? "확인" : last.includes("끝") ? "끝" : "준비됨";
      chunks = [];
      for (let i = 0; i < text.length; i += 50) chunks.push({ content: text.slice(i, i + 50) });
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (reasoning !== "") res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { reasoning }, finish_reason: null }] })}\n\n`);
    chunks.forEach((d, i) =>
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: d, finish_reason: i === chunks.length - 1 ? (d["tool_calls"] === undefined ? "stop" : "tool_calls") : null }] })}\n\n`),
    );
    const usage: Record<string, unknown> = { prompt_tokens: prompt, completion_tokens: 3 };
    if (b.reportCache === true) usage["prompt_tokens_details"] = { cached_tokens: cached };
    res.write(`data: ${JSON.stringify({ choices: [], usage })}\n\n`);
    res.end("data: [DONE]\n\n");
  };
}

describe("codeagent model check --full — qwen/H100 점검(M37)", () => {
  it("정상 vLLM: 강도별 응답·긴 스트리밍·캐시 적중·강도를 바꿔도 캐시 유지", async () => {
    server = await startFakeServer(fakeVllm({ reportCache: true }));
    writeSettings(server.url);
    const r = await cli(["model", "check", "--mode", "native", "--full"]);
    expect(r.out).toContain("off: 통과");
    expect(r.out).toContain("high: 통과");
    expect(r.out).toMatch(/긴 스트리밍\n {2}통과/);
    expect(r.out).toContain("캐시 적중");
    expect(r.out).toContain("강도를 바꿔도 캐시 유지");
    expect(r.out).toContain("모두 통과");
    expect(r.out).not.toContain("경고");
    expect(r.code).toBe(0);
    // 강도 파라미터가 프로필 값 그대로 나갔다
    expect(server.requests.map((q) => q.body["reasoning_effort"])).toEqual(expect.arrayContaining(["none", "low", "medium", "high"]));
  });

  it("파라미터를 거부하면 실패, 강도를 무시하면 경고, 캐시 토큰이 없으면 판정 불가", async () => {
    server = await startFakeServer(fakeVllm({ reject: "none", ignoreEffort: true }));
    writeSettings(server.url);
    const r = await cli(["model", "check", "--mode", "native", "--full"]);
    expect(r.out).toContain("off: 실패");
    expect(r.out).toContain("서버가 받지 않습니다 — 점검표 10-2");
    expect(r.out).toContain("추론 길이가 같습니다");
    expect(r.out).toContain("판정 불가");
    expect(r.code).toBe(1);
  });

  it("강도가 바뀌면 캐시가 깨지는 서버를 알아본다", async () => {
    server = await startFakeServer(fakeVllm({ reportCache: true, cachePerEffort: true }));
    writeSettings(server.url);
    const r = await cli(["model", "check", "--mode", "native", "--full"]);
    expect(r.out).toContain("강도를 바꾸면 캐시가 깨진다");
    expect(r.code).toBe(0);
  });
});

describe("codeagent bench context(M37)", () => {
  it("크기 문구·채움 글", () => {
    expect(parseSize("128k")).toBe(131072);
    expect(parseSize("1m")).toBe(1048576);
    expect(parseSize("2000")).toBe(2000);
    expect(parseSize("x")).toBeUndefined();
    const a = filler("s1", 5000);
    expect(a.length).toBeGreaterThanOrEqual(5000);
    expect(a.startsWith("[s1]")).toBe(true);
    expect(filler("s2", 5000)).not.toBe(a);
  });

  it("글자당 토큰을 맞춰 크기별·동시 요청을 재고 JSON·표로 남긴다. 요청마다 앞부분이 다르다", async () => {
    server = await startFakeServer(fakeVllm({ reportCache: true }));
    writeSettings(server.url);
    const out = path.join(home, "bench", "qwen.json");
    const r = await cli(["bench", "context", "--sizes", "2k,8k", "--concurrency", "1,3", "--out", out, "--label", "가짜 vLLM"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("글자당 토큰 0.25");
    const saved = JSON.parse(readFileSync(out, "utf8")) as { samples: Array<{ size: number; concurrency: number; promptTokens: number; firstTokenMs: number }> };
    expect(saved.samples).toHaveLength(2 * (1 + 3));
    const big = saved.samples.filter((s) => s.size === 8192);
    expect(big.every((s) => Math.abs(s.promptTokens - 8192) / 8192 < 0.05)).toBe(true);
    expect(saved.samples.every((s) => typeof s.firstTokenMs === "number")).toBe(true);
    expect(readFileSync(out.replace(/\.json$/, ".md"), "utf8")).toContain("| 8192 | 3 |");
    // 콜드 prefill: 같은 system 을 두 번 보내지 않았다
    const systems = server.requests.map((q) => JSON.stringify((q.body["messages"] as unknown[])[0]));
    expect(new Set(systems).size).toBe(systems.length);
    // 가장 낮은 강도(off)로 잰다
    expect(server.requests.every((q) => q.body["reasoning_effort"] === "none")).toBe(true);
  });

  it("잘못된 인자는 2, 서버 오류가 있으면 1", async () => {
    expect((await cli(["bench"])).code).toBe(2);
    expect((await cli(["bench", "context", "--sizes", "abc"])).code).toBe(2);
    expect((await cli(["bench", "context", "--concurrency", "0"])).code).toBe(2);
    server = await startFakeServer(fakeVllm({ reject: "none" }));
    writeSettings(server.url);
    expect((await cli(["bench", "context", "--sizes", "2k"])).code).toBe(1);
  });
});
