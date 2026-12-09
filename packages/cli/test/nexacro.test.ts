import path from "node:path";
import { describe, expect, it } from "vitest";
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
