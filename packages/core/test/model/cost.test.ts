import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import type { TaskEvent } from "../../src/agent/events.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import { parseModelCost } from "../../src/config/models.js";
import type { ModelProfile } from "../../src/config/schema.js";
import { addCall, callCost, describeTotals, emptyTotals } from "../../src/model/cost.js";
import { OpenAICompatibleProvider } from "../../src/model/openai.js";
import { UsageLedger, monthOf, type UsageEntry } from "../../src/usage/ledger.js";
import { delta, sse, startFakeServer, type FakeServer } from "../helpers/fake-server.js";
import { tempProject, type TempProject } from "../helpers/project.js";

const usd = { currency: "USD", inputPer1M: 3, outputPer1M: 15, cachedInputPer1M: 0.3 };

describe("비용 계산(M35)", () => {
  it("캐시 입력은 캐시 단가로, 나머지 입력·출력은 각 단가로", () => {
    expect(callCost({ promptTokens: 1_000_000, completionTokens: 0 }, usd)).toBeCloseTo(3);
    expect(callCost({ promptTokens: 1_000_000, completionTokens: 1_000_000, cachedPromptTokens: 800_000 }, usd)).toBeCloseTo(0.6 + 0.24 + 15);
    expect(callCost({ promptTokens: 10, completionTokens: 1 }, undefined)).toBeUndefined();
    expect(callCost(undefined, usd)).toBeUndefined();
    // 캐시 단가가 없으면 입력 단가
    expect(callCost({ promptTokens: 100, completionTokens: 0, cachedPromptTokens: 100 }, { currency: "USD", inputPer1M: 1, outputPer1M: 1 })).toBeCloseTo(0.0001);
  });

  it("합계는 통화별로 더하고 단가 없는 호출은 토큰만 센다", () => {
    let t = emptyTotals();
    t = addCall(t, { promptTokens: 100, completionTokens: 10, cost: 0.5, currency: "USD" });
    t = addCall(t, { promptTokens: 50, completionTokens: 5, cachedPromptTokens: 40 });
    t = addCall(t, { promptTokens: 1, completionTokens: 1, cost: 700, currency: "KRW" });
    expect(t).toEqual({ calls: 3, promptTokens: 151, completionTokens: 16, cachedPromptTokens: 40, costs: { USD: 0.5, KRW: 700 } });
    expect(describeTotals(t)).toBe("모델 호출 3회 · 입력 151(캐시 40) · 출력 16 토큰 · 0.5000 USD + 700.00 KRW");
  });

  it("단가 문구: 입력 출력 [캐시] 통화", () => {
    expect(parseModelCost(["3", "15", "USD"])).toEqual({ currency: "USD", inputPer1M: 3, outputPer1M: 15 });
    expect(parseModelCost(["3", "15", "0.3", "USD"])).toEqual(usd);
    for (const bad of [["3", "USD"], ["3", "15", "usd"], ["-1", "15", "USD"], ["a", "15", "USD"], ["1", "2", "3", "4", "USD"]]) expect(parseModelCost(bad)).toBeUndefined();
  });
});

describe("호출량 장부·월 한도(M35)", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "codeagent-usage-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const entry = (over: Partial<UsageEntry>): UsageEntry => ({
    at: new Date().toISOString(),
    project: "p1",
    taskId: "t1",
    model: "claude",
    external: true,
    promptTokens: 100,
    completionTokens: 10,
    ...over,
  });

  it("월 파일에 숫자만 적고, 외부·모델별로 합친다. 깨진 줄은 건너뛴다", () => {
    const ledger = new UsageLedger(dir);
    ledger.record(entry({ cost: 4, currency: "USD" }));
    ledger.record(entry({ model: "local", external: false }));
    ledger.record(entry({ at: "2025-01-15T00:00:00.000Z", cost: 100, currency: "USD" }));
    writeFileSync(path.join(ledger.dir, `${monthOf()}.jsonl`), "{깨짐\n", { flag: "a" });
    const s = ledger.summary();
    expect(s.all.calls).toBe(2);
    expect(s.external.costs).toEqual({ USD: 4 });
    expect(Object.keys(s.byModel).sort()).toEqual(["claude", "local"]);
    expect(s.skipped).toBe(1);
    expect(ledger.months()).toContain("2025-01");
  });

  it("한도: 사내 모델·한도 없음은 통과, 단가 없음·통화 다름은 막음(닫힌 쪽), 닿으면 막음", () => {
    const ledger = new UsageLedger(dir); // 이번 달 외부 4 USD
    const ext = { id: "claude", external: true, cost: usd };
    expect(ledger.check(ext, undefined)).toBeUndefined();
    expect(ledger.check({ id: "local", external: false }, { currency: "USD", amount: 1 })).toBeUndefined();
    expect(ledger.check(ext, { currency: "USD", amount: 5 })).toBeUndefined();
    expect(ledger.check(ext, { currency: "USD", amount: 4 })).toMatch(/월 한도에 닿았습니다: 4\.00 USD \/ 4\.00 USD/);
    expect(ledger.check({ id: "x", external: true }, { currency: "USD", amount: 5 })).toMatch(/단가\(cost\)가 없어/);
    expect(ledger.check({ ...ext, cost: { ...usd, currency: "KRW" } }, { currency: "USD", amount: 5 })).toMatch(/통화/);
  });
});

describe.runIf(process.platform === "win32")("작업 호출량·한도(M35)", () => {
  let home: TempProject;
  let project: TempProject | undefined;
  let server: FakeServer | undefined;
  const settings = parseSettings(DEFAULT_SETTINGS, "test");
  const gemma = settings.profiles["gemma-small"] as ModelProfile;
  beforeAll(() => {
    home = tempProject();
  });
  afterAll(() => home.cleanup());
  afterEach(async () => {
    await server?.close();
    server = undefined;
    project?.cleanup();
    project = undefined;
  });

  const usage = (p: number, c: number, cached = 0): unknown => ({ choices: [], usage: { prompt_tokens: p, completion_tokens: c, prompt_tokens_details: { cached_tokens: cached } } });

  it("모델 호출마다 비용을 붙이고 장부에 적으며, 한도에 닿으면 다음 호출 전에 멈춘다", async () => {
    project = tempProject({ "a.txt": "x\n" });
    const toolCall = sse(delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: JSON.stringify({ path: "a.txt" }) } }] }, "tool_calls"), usage(1_000_000, 100_000, 500_000));
    server = await startFakeServer(toolCall, toolCall, sse(delta({ content: "끝" }, "stop"), usage(10, 1)));
    const dataDir = path.join(home.base, "data");
    mkdirSync(dataDir, { recursive: true });
    const ledger = new UsageLedger(dataDir);
    let limit = 100;
    const events: TaskEvent[] = [];
    const agent = new Agent({
      projectRoot: project.root,
      settings,
      provider: new OpenAICompatibleProvider({ baseUrl: server.url, model: "big", profile: gemma, timeouts: settings.timeouts, retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 }, external: true }),
      profile: gemma,
      modelLabel: "cloud",
      meter: { id: "claude", external: true, cost: usd },
      usage: { check: (m) => ledger.check(m, { currency: "USD", amount: limit }), record: (e) => ledger.record(e) },
      mode: "auto",
      plan: false,
      verify: false,
      approver: () => Promise.resolve({ approved: true }),
      dirs: { configDir: path.join(home.base, "config"), dataDir },
      onEvent: (e) => {
        events.push(e);
        // 첫 호출(3.15 USD)이 끝나면 한도를 3 으로 내린다 → 두 번째 호출 전에 멈춘다
        if (e.type === "model_done") limit = 3;
      },
    });
    const result = await agent.run("읽어라");
    const done = events.filter((e) => e.type === "model_done");
    expect(done).toHaveLength(1);
    expect(done[0]).toMatchObject({ model: "claude", external: true, currency: "USD", cachedPromptTokens: 500_000 });
    expect(done[0]?.type === "model_done" && done[0].cost).toBeCloseTo(1.5 + 0.15 + 1.5);
    expect(result.status).toBe("failed");
    expect(result.summary).toMatch(/월 한도에 닿았습니다/);
    expect(server.requests).toHaveLength(1);
    expect(result.usage).toMatchObject({ calls: 1, promptTokens: 1_000_000, completionTokens: 100_000 });
    const finished = events.find((e) => e.type === "task_finished");
    expect(finished?.type === "task_finished" && finished.usage?.calls).toBe(1);
    const s = ledger.summary();
    expect(s.external.calls).toBe(1);
    expect(s.external.costs["USD"]).toBeCloseTo(3.15);
  }, 60000);
});
