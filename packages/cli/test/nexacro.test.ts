import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { run } from "../src/main.js";

const tasks = path.resolve(import.meta.dirname, "../../../eval/tasks");

async function cli(args: string[]): Promise<{ code: number; out: string }> {
  const out: string[] = [];
  const code = await run(args, { out: (l) => out.push(l), err: (l) => out.push(l) });
  return { code, out: out.join("\n") };
}

describe("codeagent nexacro lint", () => {
  it("폴더 아래 xfdl 을 모두 검사하고 오류가 있으면 1", async () => {
    const r = await cli(["nexacro", "lint", path.join(tasks, "nexacro-fix-binding")]);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/repo\/Base\/EmpList\.xfdl:46:80 \[error\] bind-column: .*EMP_NAEM/);
    expect(r.out).toContain("xfdl 2개 · 오류 1 · 경고 0");
  });

  it("오류가 없으면 0, 잘못된 사용은 2", async () => {
    expect((await cli(["nexacro", "lint", path.join(tasks, "nexacro-add-column", "expected")])).code).toBe(0);
    expect((await cli(["nexacro", "lint"])).code).toBe(2);
    expect((await cli(["nexacro", "lint", "no-such-dir"])).code).toBe(2);
  });
});

describe("codeagent nexacro index·search·eval", () => {
  const retrieval = path.resolve(import.meta.dirname, "../../../eval/retrieval");
  let home: string;
  const saved = process.env.CODEAGENT_HOME;
  beforeAll(() => {
    home = mkdtempSync(path.join(tmpdir(), "codeagent-cli-nx-"));
    process.env.CODEAGENT_HOME = home;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.CODEAGENT_HOME;
    else process.env.CODEAGENT_HOME = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it("색인이 없으면 search 는 1, index 뒤에는 찾는다(데이터 폴더에만 쓴다)", async () => {
    expect((await cli(["nexacro", "search", "addColumn"])).code).toBe(1);
    const r = await cli(["nexacro", "index", "--docs", path.join(retrieval, "nexacro", "docs"), "--examples", path.join(retrieval, "nexacro", "examples")]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/파일 13개 · 조각 \d+개\(문서 \d+ · 예제 \d+\)/);
    expect(r.out).toContain(path.join(home, "data", "nexacro"));
    const s = await cli(["nexacro", "search", "Dataset", "열", "추가", "addColumn"]);
    expect(s.out).toMatch(/^1\. \[[\d.]+\] 문서 docs\/Dataset\.md:\d+ — Dataset > 메서드 > addColumn/);
    expect((await cli(["nexacro", "search", "addRow", "--kind", "example"])).out).not.toContain("문서 ");
  });

  it("잘못된 사용은 2", async () => {
    expect((await cli(["nexacro", "index"])).code).toBe(2);
    expect((await cli(["nexacro", "index", "--docs"])).code).toBe(2);
    expect((await cli(["nexacro", "index", "--doc", "x"])).code).toBe(2);
    expect((await cli(["nexacro", "index", "--docs", "no-such-dir"])).code).toBe(2);
    expect((await cli(["nexacro", "search", "x", "--kind", "bad"])).code).toBe(2);
    expect((await cli(["nexacro", "eval"])).code).toBe(2);
    expect((await cli(["nexacro"])).code).toBe(2);
  });

  it("eval: 세트로 상위 k 적중률 보고서", async () => {
    const out = path.join(home, "report.md");
    const r = await cli(["nexacro", "eval", path.join(retrieval, "nexacro.json"), "--out", out, "--no-aliases"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/상위 5 적중: \d+\/26/);
    expect(readFileSync(out, "utf8")).toContain("(별칭 없음)");
  });
});
