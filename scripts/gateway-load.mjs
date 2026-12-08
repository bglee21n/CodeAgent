#!/usr/bin/env node
/**
 * 게이트웨이 부하 측정(2단계 M14): 가상 사용자 N명이 동시에 스트리밍 요청을 보내 순번 주석·대기·처리량을 잰다.
 * 빌드된 게이트웨이(packages/gateway/dist)를 임시 폴더 설정으로 띄운다.
 *
 *   node scripts/gateway-load.mjs --upstream http://127.0.0.1:11434/v1 --model gemma4:e4b --users 5 --rounds 3 --concurrency 1
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { parseArgs, TextDecoder } from "node:util";
import { pathToFileURL, fileURLToPath } from "node:url";

const { values } = parseArgs({
  options: {
    upstream: { type: "string", default: "http://127.0.0.1:11434/v1" },
    model: { type: "string", default: "gemma4:e4b" },
    users: { type: "string", default: "5" },
    rounds: { type: "string", default: "3" },
    concurrency: { type: "string", default: "1" },
    "max-tokens": { type: "string", default: "120" },
  },
});
const users = Number(values.users);
const rounds = Number(values.rounds);
const concurrency = Number(values.concurrency);

const root = path.resolve(fileURLToPath(import.meta.url), "../..");
const gw = await import(pathToFileURL(path.join(root, "packages/gateway/dist/index.js")).href);
const dir = mkdtempSync(path.join(tmpdir(), "gw-load-"));
const loaded = gw.parseConfig(
  { listen: { host: "127.0.0.1", port: 0 }, upstream: { baseUrl: values.upstream }, concurrency, maxQueue: 64, queueCommentIntervalMs: 1000 },
  path.join(dir, "gateway.json"),
);
const store = new gw.TokenStore(loaded.tokensFile);
const tokens = Array.from({ length: users }, (_, i) => store.add(`user${i + 1}`));
const gateway = await gw.startGateway(loaded);

const prompts = ["1부터 15까지 쉼표로 이어 써라.", "한국의 계절 네 가지를 한 줄씩 써라.", "TypeScript 의 장점 세 가지를 짧게 써라."];

async function one(token, round) {
  const t0 = performance.now();
  const res = await fetch(`${gateway.url}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({
      model: values.model,
      stream: true,
      max_tokens: Number(values["max-tokens"]),
      reasoning_effort: "none",
      messages: [{ role: "user", content: prompts[round % prompts.length] }],
    }),
  });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let comments = 0;
  let maxAhead = 0;
  let firstToken;
  let buffer = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let i;
    while ((i = buffer.indexOf("\n\n")) >= 0) {
      const event = buffer.slice(0, i);
      buffer = buffer.slice(i + 2);
      const m = /^: queue position=(\d+) ahead=(\d+)/.exec(event);
      if (m) {
        comments++;
        maxAhead = Math.max(maxAhead, Number(m[2]));
      } else if (event.startsWith("data:") && firstToken === undefined) firstToken = performance.now() - t0;
    }
  }
  return { status: res.status, comments, maxAhead, firstTokenMs: firstToken ?? NaN, totalMs: performance.now() - t0 };
}

const started = performance.now();
const results = await Promise.all(
  tokens.map(async (token) => {
    const out = [];
    for (let r = 0; r < rounds; r++) out.push(await one(token, r));
    return out;
  }),
);
const wall = performance.now() - started;
await gateway.close();

const flat = results.flat();
const usage = readFileSync(gateway.logs.file("usage"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const completion = usage.reduce((s, r) => s + (r.completionTokens ?? 0), 0);
const pct = (arr, p) => {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};
const queueMs = usage.map((r) => r.queueMs);
console.log(
  JSON.stringify(
    {
      upstream: values.upstream,
      model: values.model,
      users,
      rounds,
      gatewayConcurrency: concurrency,
      requests: flat.length,
      ok: flat.filter((r) => r.status === 200).length,
      wallSeconds: +(wall / 1000).toFixed(1),
      completionTokens: completion,
      tokensPerSecond: +(completion / (wall / 1000)).toFixed(1),
      queueMs: { p50: pct(queueMs, 50), p90: pct(queueMs, 90), max: Math.max(...queueMs) },
      firstTokenMs: { p50: Math.round(pct(flat.map((r) => r.firstTokenMs), 50)), max: Math.round(Math.max(...flat.map((r) => r.firstTokenMs))) },
      requestsWithQueueComments: flat.filter((r) => r.comments > 0).length,
      maxAheadSeen: Math.max(...flat.map((r) => r.maxAhead)),
    },
    null,
    2,
  ),
);
rmSync(dir, { recursive: true, force: true });
