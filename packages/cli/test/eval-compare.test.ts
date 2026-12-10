import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { run } from "../src/main.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "codeagent-compare-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => out.push(l) });
  return { code, out: out.join("\n") };
}

const outcome = (id: string, status: string) => ({ id, language: "node", vcs: "none", status, durationMs: 1000, steps: 1, promptTokens: 1, completionTokens: 1, toolCalls: 0, approvalRequests: [], verifyRuns: 0 });
const report = (model: string, statuses: string[]) => ({ format: 1, runId: "r", startedAt: "a", finishedAt: "b", model, profile: "p", codeagentVersion: "0.5.0", outcomes: statuses.map((s, i) => outcome(`t${i}`, s)) });

describe("codeagent eval compare(M38)", () => {
  it("폴더의 보고서를 읽어 비교표를 내고, 보고서가 아닌 JSON 은 건너뛴다", async () => {
    writeFileSync(path.join(dir, "a.json"), JSON.stringify(report("gemma", ["passed", "failed"])));
    writeFileSync(path.join(dir, "b.json"), JSON.stringify(report("qwen", ["passed", "passed"])));
    writeFileSync(path.join(dir, "bench.json"), JSON.stringify({ samples: [] }));
    const out = path.join(dir, "cmp.md");
    const r = await cli(["eval", "compare", dir, "--out", out]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("평가 보고서가 아니라 건너뜀");
    expect(r.out).toContain("| gemma | 1 | **50%**");
    expect(r.out).toContain("| qwen | 1 | **100%**");
    expect(readFileSync(out, "utf8")).toContain("# 평가 비교");
  });

  it("인자가 없거나 보고서가 없으면 2", async () => {
    expect((await cli(["eval", "compare"])).code).toBe(2);
    expect((await cli(["eval", "compare", path.join(dir, "없음.json")])).code).toBe(2);
    writeFileSync(path.join(dir, "x.json"), "{}");
    expect((await cli(["eval", "compare", path.join(dir, "x.json")])).code).toBe(2);
  });
});
