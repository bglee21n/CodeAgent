/**
 * 등록 도구의 실행 방식 command(4단계 M25).
 *
 * 입력 값을 셸 문자열로 조립하지 않는다. 인자 틀의 항목 하나가 늘 인자 하나이고, Windows 명령줄 규칙
 * (CommandLineToArgvW)대로 따옴표를 붙여 .NET ProcessStartInfo 로 실행 파일을 직접 띄운다.
 * PowerShell 5.1 의 `& exe args` 는 인자 안의 큰따옴표를 그대로 넘겨 인자 경계가 깨지므로 쓰지 않는다.
 * 실행은 run_command 와 같은 PowerShell 실행기(환경변수 허용 목록·Job Object·타임아웃·출력 상한)를 지난다.
 */
import path from "node:path";
import type { RegisteredToolRun } from "../config/schema.js";
import { agentDirs } from "../paths.js";
import { ensureJobHelper, psQuote } from "../shell/job.js";
import { childEnv, runCommand } from "../shell/runner.js";
import { fail, type ToolContext, type ToolResult } from "./types.js";

type CommandRun = Extract<RegisteredToolRun, { kind: "command" }>;

/** CommandLineToArgvW 가 다시 같은 인자 하나로 읽는 글(MSVCRT 규칙) */
export function quoteWindowsArg(arg: string): string {
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === "\\") {
      backslashes++;
    } else if (ch === '"') {
      out += "\\".repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += "\\".repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  return `${out}${"\\".repeat(backslashes * 2)}"`;
}

/**
 * 인자 틀을 채운다. "{이름}" 은 입력 값, "{projectRoot}" 는 프로젝트 폴더.
 * 값이 없는(선택) 인자가 든 항목은 통째로 뺀다(빈 인자를 만들지 않는다).
 */
export function expandArgs(template: readonly string[], input: Readonly<Record<string, unknown>>, projectRoot: string): string[] {
  const out: string[] = [];
  for (const item of template) {
    let missing = false;
    const value = item.replace(/\{([^{}]*)\}/g, (_, name: string) => {
      if (name === "projectRoot") return projectRoot;
      const v = input[name];
      if (v === undefined) {
        missing = true;
        return "";
      }
      return String(v);
    });
    if (!missing) out.push(value);
  }
  return out;
}

/** 실행기에 넘기는 PowerShell 글: 실행 파일을 셸 없이 띄우고 종료 코드를 돌려준다 */
export function commandScript(executable: string, args: readonly string[]): string {
  return [
    // 실행 파일을 못 찾으면 예외가 이어지지 않고 여기서 끝나야 한다(종료 코드 0 으로 새지 않게)
    "$ErrorActionPreference = 'Stop'",
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    `$psi.FileName = ${psQuote(executable)}`,
    `$psi.Arguments = ${psQuote(args.map(quoteWindowsArg).join(" "))}`,
    "$psi.UseShellExecute = $false",
    "$p = [System.Diagnostics.Process]::Start($psi)",
    "$p.WaitForExit()",
    "exit $p.ExitCode",
  ].join("\n");
}

export async function runCommandLine(run: CommandRun, input: Readonly<Record<string, unknown>>, ctx: ToolContext): Promise<ToolResult> {
  const shell = ctx.settings.shell;
  const args = expandArgs(run.args, input, ctx.fs.root);
  const timeoutMs = Math.min(run.timeoutMs ?? shell.defaultTimeoutMs, shell.maxTimeoutMs);
  let result;
  try {
    const jobHelper = await ensureJobHelper(path.join(agentDirs().dataDir, "bin"), shell.executable);
    result = await runCommand({
      command: commandScript(run.executable, args),
      cwd: ctx.fs.root,
      env: childEnv(process.env, shell.envAllow, shell.envSet),
      timeoutMs,
      maxOutputBytes: shell.maxOutputBytes,
      executable: shell.executable,
      ...(jobHelper === undefined ? {} : { jobHelper }),
      ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
      ...(ctx.onOutput === undefined ? {} : { onOutput: ctx.onOutput }),
    });
  } catch (error) {
    return fail(`등록 도구를 실행하지 못했습니다: ${(error as Error).message}`);
  }
  const status = result.timedOut
    ? `시간 초과(${Math.round(timeoutMs / 1000)}초)로 중지했습니다`
    : result.aborted
      ? "사용자가 중지했습니다"
      : `종료 코드 ${String(result.exitCode)}`;
  const body = result.output.trimEnd();
  return {
    ok: !result.timedOut && !result.aborted && result.exitCode === 0,
    output: `${status}, ${(result.durationMs / 1000).toFixed(1)}초\n${body === "" ? "(출력 없음)" : body}`,
  };
}
