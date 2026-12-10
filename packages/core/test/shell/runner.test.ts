import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import iconv from "iconv-lite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ensureJobHelper } from "../../src/shell/job.js";
import { childEnv, decodeClixml, decodeOutput, OutputBuffer, runCommand, wrapCommand, type RunOptions } from "../../src/shell/runner.js";
import { runCommandTool } from "../../src/tools/shell-tool.js";
import { settings, tempProject } from "../helpers/project.js";

const windows = process.platform === "win32";
const node = process.execPath;

let dir: string;
let jobHelper: string | undefined;
const savedHome = process.env.CODEAGENT_HOME;
beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "codeagent-run-"));
  process.env.CODEAGENT_HOME = path.join(dir, "home");
  jobHelper = await ensureJobHelper(path.join(dir, "bin"));
  // 손자를 띄우고 그 번호를 알린 뒤 기다리는 자식
  writeFileSync(
    path.join(dir, "parent.cjs"),
    [
      "const { spawn } = require('node:child_process');",
      "const detached = process.argv[2] === 'orphan';",
      "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: detached ? ['ignore', 'inherit', 'inherit'] : 'inherit', detached });",
      "console.log('GRANDCHILD ' + g.pid);",
      "if (detached) { g.unref(); process.exit(0); }",
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
});
afterAll(() => {
  if (savedHome === undefined) delete process.env.CODEAGENT_HOME;
  else process.env.CODEAGENT_HOME = savedHome;
  rmSync(dir, { recursive: true, force: true });
});

function options(command: string, extra: Partial<RunOptions> = {}, withJob = true): RunOptions {
  return {
    ...(withJob && jobHelper !== undefined ? { jobHelper } : {}),
    command,
    cwd: dir,
    env: childEnv(process.env, settings.shell.envAllow, settings.shell.envSet),
    timeoutMs: 60000,
    maxOutputBytes: 60000,
    executable: "powershell.exe",
    ...extra,
  };
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return check();
}

describe("childEnv", () => {
  it("허용 목록만 넘기고(대소문자 무시) envSet 을 덧씌운다", () => {
    const env = childEnv({ Path: "p", OPENAI_API_KEY: "secret", temp: "t" }, ["PATH", "TEMP"], { NO_COLOR: "1" });
    expect(env).toEqual({ Path: "p", temp: "t", NO_COLOR: "1" });
  });
});

describe("OutputBuffer", () => {
  it("넘치면 앞 절반·뒤 절반만 남기고 생략 바이트를 알린다", () => {
    const buffer = new OutputBuffer(10);
    for (const ch of "abcdefghijklmnopqrstuvwxyz") buffer.push(Buffer.from(ch));
    expect(buffer.dropped).toBe(16);
    expect(buffer.text()).toBe("abcde\n… (출력 16바이트 생략) …\nvwxyz");
  });

  it("잘린 꼬리 앞의 UTF-8 조각은 버린다", () => {
    const buffer = new OutputBuffer(8);
    buffer.push(Buffer.from("가나다라마", "utf8"));
    expect(buffer.text()).toMatch(/^가\n… \(출력 \d+바이트 생략\) …\n마$/);
  });
});

describe("decodeOutput", () => {
  it("UTF-8 이 아니면 CP949 로 읽고 CRLF 를 LF 로", () => {
    expect(decodeOutput(Buffer.from("한글\r\n", "utf8"))).toBe("한글\n");
    expect(decodeOutput(iconv.encode("한글\r\n", "cp949"))).toBe("한글\n");
  });
});

describe("wrapCommand", () => {
  it("명령을 제 줄에 두고 종료 코드를 넘긴다", () => {
    expect(wrapCommand("npm test").split("\n")).toContain("npm test");
  });
});

describe.runIf(windows)("runCommand", () => {
  it("출력과 종료 코드를 돌려준다(네이티브 종료 코드 그대로)", async () => {
    const ok = await runCommand(options("Write-Output '파워셸 한글'"));
    expect(ok).toMatchObject({ exitCode: 0, timedOut: false, aborted: false });
    expect(ok.output.trim()).toBe("파워셸 한글");
    const native = await runCommand(options(`& "${node}" -e "console.log('노드'); process.exit(3)"`));
    expect(native.exitCode).toBe(3);
    expect(native.output.trim()).toBe("노드");
    expect((await runCommand(options("Get-Item does-not-exist"))).exitCode).toBe(1);
  });

  it("작업 폴더는 cwd, 허용 목록 밖 환경변수는 넘기지 않는다", async () => {
    process.env.CODEAGENT_TEST_SECRET = "s3cret";
    try {
      const result = await runCommand(options("Write-Output \"[$env:CODEAGENT_TEST_SECRET]\"; (Get-Location).Path"));
      expect(result.output).toContain("[]");
      expect(result.output).not.toContain("s3cret");
      expect(result.output.toLowerCase()).toContain(path.basename(dir).toLowerCase());
    } finally {
      delete process.env.CODEAGENT_TEST_SECRET;
    }
  });

  it("출력 상한을 넘으면 앞뒤만 남긴다", async () => {
    const result = await runCommand(options("1..5000 | ForEach-Object { \"line $_\" }", { maxOutputBytes: 2000 }));
    expect(result.droppedBytes).toBeGreaterThan(0);
    expect(result.output).toContain("line 1\n");
    expect(result.output).toContain("line 5000");
    expect(result.output).toContain("생략");
  });

  it.runIf(windows)("Job 도우미를 컴파일해 둔다", () => {
    expect(jobHelper).toMatch(/codeagent-job-[0-9a-f]{12}\.dll$/);
  });

  it("시간이 넘으면 손자까지 끝낸다(Job 없이 taskkill 경로)", async () => {
    let grandchild = 0;
    const result = await runCommand(
      options(
        `& "${node}" "${path.join(dir, "parent.cjs")}"`,
        {
          timeoutMs: 4000,
          onOutput: (t) => {
            const m = /GRANDCHILD (\d+)/.exec(t);
            if (m?.[1] !== undefined) grandchild = Number(m[1]);
          },
        },
        false,
      ),
    );
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).toBeNull();
    expect(grandchild).toBeGreaterThan(0);
    expect(await waitFor(() => !alive(grandchild), 5000)).toBe(true);
  }, 30000);

  it("중지하면 손자까지 끝낸다", async () => {
    const controller = new AbortController();
    let grandchild = 0;
    const result = await runCommand(
      options(`& "${node}" "${path.join(dir, "parent.cjs")}"`, {
        signal: controller.signal,
        onOutput: (t) => {
          const m = /GRANDCHILD (\d+)/.exec(t);
          if (m?.[1] !== undefined) {
            grandchild = Number(m[1]);
            controller.abort();
          }
        },
      }),
    );
    expect(result.aborted).toBe(true);
    expect(await waitFor(() => !alive(grandchild), 5000)).toBe(true);
  }, 30000);

  it("자식이 먼저 끝나 고아가 된 손자가 출력을 쥐고 있어도 끝내고 돌아온다", async () => {
    let grandchild = 0;
    const result = await runCommand(
      options(`& "${node}" "${path.join(dir, "parent.cjs")}" orphan`, {
        onOutput: (t) => {
          const m = /GRANDCHILD (\d+)/.exec(t);
          if (m?.[1] !== undefined) grandchild = Number(m[1]);
        },
      }),
    );
    expect(result.timedOut).toBe(false);
    expect(result.durationMs).toBeLessThan(20000);
    expect(grandchild).toBeGreaterThan(0);
    expect(await waitFor(() => !alive(grandchild), 5000)).toBe(true);
  }, 30000);
});

describe.runIf(windows)("run_command 도구", () => {
  it("프로젝트 루트에서 실행하고 상태 줄을 붙인다", async () => {
    const project = tempProject({ "a.txt": "hello" });
    try {
      const result = await runCommandTool.run({ command: "Get-Content a.txt" }, project.ctx());
      expect(result.ok).toBe(true);
      expect(result.output).toMatch(/^종료 코드 0, [\d.]+초\nhello$/);
      const failed = await runCommandTool.run({ command: `& "${node}" -e "process.exit(2)"` }, project.ctx());
      expect(failed.ok).toBe(false);
      expect(failed.output).toMatch(/^종료 코드 2/);
    } finally {
      project.cleanup();
    }
  });

  it("git 안전 설정(core.fsmonitor=false)을 환경변수로 늘 붙인다(PRD 15.9)", async () => {
    const project = tempProject({ "a.txt": "hello" });
    try {
      const ctx = project.ctx();
      // 사용자 설정의 envSet 에 없어도 붙는다
      ctx.settings = { ...ctx.settings, shell: { ...ctx.settings.shell, envSet: {} } };
      const result = await runCommandTool.run({ command: "Write-Output \"$env:GIT_CONFIG_KEY_0=$env:GIT_CONFIG_VALUE_0\"" }, ctx);
      expect(result.output).toContain("core.fsmonitor=false");
    } finally {
      project.cleanup();
    }
  });

  it("classify 는 파서로 판정한다", async () => {
    const project = tempProject({ "a.txt": "hello" });
    try {
      const ctx = { ...project.ctx(), verifyCommands: ["npm test"] };
      expect(await runCommandTool.classify({ command: "npm test" }, ctx)).toMatchObject({ grade: "verify" });
      expect(await runCommandTool.classify({ command: "cat a.txt" }, ctx)).toMatchObject({ grade: "read", paths: ["a.txt"] });
    } finally {
      project.cleanup();
    }
  });
});

describe("PowerShell CLIXML 오류 출력", () => {
  it("오류 문자열만 글로 풀고 진행 표시는 버린다(닫는 태그가 없어도)", () => {
    const raw = [
      "종료 코드 1",
      "#< CLIXML",
      '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04"><Obj S="progress" RefId="0"><MS><PR N="Record"><AV>준비</AV></PR></MS></Obj>' +
        '<S S="Error">위치 a.ps1:96 문자:1_x000D__x000A_</S><S S="Error">+ }_x000D__x000A_</S><S S="Error">식에서 예기치 않은 &apos;}&apos; 토큰입니다._x000D__x000A_</S>' +
        '<S S="warning">조심_x000D__x000A_</S></Objs>',
      '<Objs Version="1.1.0.1"><S S="Error">잘림',
    ].join("\n");
    const text = decodeClixml(raw);
    expect(text).not.toContain("CLIXML");
    expect(text).not.toContain("<");
    expect(text).not.toContain("_x000D_");
    expect(text).not.toContain("준비");
    expect(text).toContain("위치 a.ps1:96 문자:1\n+ }\n식에서 예기치 않은 '}' 토큰입니다.\nWARNING: 조심\n");
    expect(text).toContain("잘림");
    expect(decodeClixml('보통 출력 <S S="Error">x</S>')).toBe('보통 출력 <S S="Error">x</S>');
  });

  it.runIf(windows)("스크립트 구문 오류가 사람이 읽는 글로 온다", async () => {
    writeFileSync(path.join(dir, "bad.ps1"), "function a {\n  1\n}\n}\n");
    const result = await runCommand(options('.\\bad.ps1; Write-Error "boom"'));
    expect(result.output).not.toContain("CLIXML");
    expect(result.output).not.toContain("_x000D_");
    expect(result.output).toContain("bad.ps1:4");
    expect(result.output).toContain("boom");
  }, 60000);
});
