import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { VERSION } from "@codeagent/core";
import { run } from "../src/main.js";

async function capture(argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await run(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out, err };
}

describe("codeagent CLI", () => {
  let home: string;
  let saved: string | undefined;

  beforeEach(() => {
    home = mkdtempSync(path.join(tmpdir(), "codeagent-cli-"));
    saved = process.env["CODEAGENT_HOME"];
    process.env["CODEAGENT_HOME"] = home;
  });

  afterEach(() => {
    if (saved === undefined) delete process.env["CODEAGENT_HOME"];
    else process.env["CODEAGENT_HOME"] = saved;
    rmSync(home, { recursive: true, force: true });
  });

  it.each([["--version"], ["-v"]])("%s 는 버전을 출력한다", async (flag) => {
    expect(await capture([flag])).toEqual({ code: 0, out: [`codeagent ${VERSION}`], err: [] });
  });

  it("인자가 없으면 도움말을 출력한다", async () => {
    const result = await capture([]);
    expect(result.code).toBe(0);
    expect(result.out[0]).toContain("사용법");
  });

  it("모르는 명령은 종료 코드 2", async () => {
    const result = await capture(["fly"]);
    expect(result.code).toBe(2);
    expect(result.err[0]).toContain("fly");
  });

  it("paths 는 CODEAGENT_HOME 아래 위치를 보여 준다", async () => {
    const result = await capture(["paths", "--project", home]);
    expect(result.code).toBe(0);
    expect(result.out.join("\n")).toContain(path.join(home, "config", "settings.json"));
    expect(result.out.some((l) => l.startsWith("체크포인트: ") && l.includes(path.join(home, "data", "projects"))))
      .toBe(true);
  });

  it("paths --project 에 없는 폴더를 주면 종료 코드 2", async () => {
    expect((await capture(["paths", "--project", path.join(home, "없음")])).code).toBe(2);
  });
});
