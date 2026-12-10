import { statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { Settings } from "../config/schema.js";
import { agentDirs } from "../paths.js";
import { subprojectAt } from "../project/subprojects.js";
import { classifyParsed } from "../shell/classify.js";
import { PowerShellParser, type CommandParser } from "../shell/ps-parser.js";
import { ensureJobHelper } from "../shell/job.js";
import { childEnv, runCommand } from "../shell/runner.js";
import { fail, type AgentTool, type ToolContext } from "./types.js";

const parsers = new Map<string, PowerShellParser>();

/** 설정의 PowerShell 로 만든 파서(실행 파일마다 하나, 캐시 공유) */
export function defaultParser(settings: Settings): CommandParser {
  const exe = settings.shell.executable;
  let parser = parsers.get(exe);
  if (parser === undefined) {
    parser = new PowerShellParser(exe);
    parsers.set(exe, parser);
  }
  return parser;
}

/** cwd 입력을 프로젝트 안 폴더(상대 경로)로 푼다. 밖·없는 폴더·파일이면 오류 */
export function resolveCwd(input: string | undefined, ctx: ToolContext): string {
  if (input === undefined || input === "." || input === "./") return "";
  const resolved = ctx.fs.resolve(input, "read");
  let isDir: boolean;
  try {
    isDir = statSync(resolved.abs).isDirectory();
  } catch {
    isDir = false;
  }
  if (!isDir) throw new Error(`작업 폴더가 프로젝트 안의 폴더가 아닙니다: ${input}`);
  return resolved.rel;
}

/** 그 폴더에서 verify 로 볼 검증 명령. 서브 프로젝트 루트일 때만 그 서브 프로젝트의 명령 */
export function verifyCommandsAt(cwd: string, ctx: ToolContext): readonly string[] {
  if (ctx.subprojects === undefined) return cwd === "" ? (ctx.verifyCommands ?? []) : [];
  return subprojectAt(ctx.subprojects, cwd)?.verifyCommands ?? [];
}

/**
 * 셸에서 도는 git 에 붙이는 안전 설정(PRD 15.9). 형상 관리 어댑터의 `-c core.fsmonitor=false` 와 같은 것을
 * 환경변수 설정(GIT_CONFIG_COUNT, git 2.31+)으로 준다 — 조회로 자동 실행되는 git status·log 가 저장소 설정의
 * fsmonitor 명령을 실행하지 않게. 설정(shell.envSet)이 아니라 고정값이다: 사용자 설정이 빠뜨려도 늘 붙는다.
 */
export const SHELL_GIT_SAFETY: Readonly<Record<string, string>> = {
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "core.fsmonitor",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "core.pager",
  GIT_CONFIG_VALUE_1: "cat",
  GIT_TERMINAL_PROMPT: "0",
};

const RunCommandInput = z.strictObject({
  command: z.string().min(1).describe("PowerShell 명령 한 줄"),
  cwd: z
    .string()
    .min(1)
    .optional()
    .describe("작업 폴더(프로젝트 루트 기준 상대 경로). 생략하면 루트. 서브 프로젝트의 검증 명령은 그 서브 프로젝트 폴더에서 부른다"),
  timeout_seconds: z.int().positive().optional().describe("제한 시간(초). 생략하면 설정의 기본값"),
});
type RunCommandInput = z.infer<typeof RunCommandInput>;

export const runCommandTool: AgentTool<RunCommandInput> = {
  name: "run_command",
  description:
    "PowerShell 명령을 실행하고 출력과 종료 코드를 돌려준다. 테스트·빌드·린트 같은 검증 명령에 쓴다. " +
    "파일 읽기·검색·수정은 전용 도구를 쓴다. 명령을 ; | 로 잇거나 변수를 쓰면 사용자 승인이 필요하다.",
  input: RunCommandInput,
  async classify(input, ctx) {
    const parser = ctx.commandParser ?? defaultParser(ctx.settings);
    let cwd: string;
    try {
      cwd = resolveCwd(input.cwd, ctx);
    } catch (error) {
      return { grade: "exec", reason: (error as Error).message, paths: [] };
    }
    const parsed = await parser.parse(input.command, ctx.signal);
    return classifyParsed(parsed, { fs: ctx.fs, verifyCommands: verifyCommandsAt(cwd, ctx), allowedCommands: ctx.settings.policy.allowedCommands, cwd, svnServerQueries: ctx.settings.vcs.svnServerQueries });
  },
  async run(input, ctx: ToolContext) {
    const shell = ctx.settings.shell;
    let cwd: string;
    try {
      cwd = resolveCwd(input.cwd, ctx);
    } catch (error) {
      return fail((error as Error).message);
    }
    const timeoutMs = Math.min((input.timeout_seconds ?? shell.defaultTimeoutMs / 1000) * 1000, shell.maxTimeoutMs);
    let result;
    try {
      const jobHelper = await ensureJobHelper(path.join(agentDirs().dataDir, "bin"), shell.executable);
      result = await runCommand({
        command: input.command,
        cwd: cwd === "" ? ctx.fs.root : path.join(ctx.fs.root, ...cwd.split("/")),
        env: { ...childEnv(process.env, shell.envAllow, shell.envSet), ...SHELL_GIT_SAFETY },
        timeoutMs,
        maxOutputBytes: shell.maxOutputBytes,
        executable: shell.executable,
        ...(jobHelper === undefined ? {} : { jobHelper }),
        ...(ctx.signal === undefined ? {} : { signal: ctx.signal }),
        ...(ctx.onOutput === undefined ? {} : { onOutput: ctx.onOutput }),
      });
    } catch (error) {
      return fail(`명령을 실행하지 못했습니다: ${(error as Error).message}`);
    }
    const status = result.timedOut
      ? `시간 초과(${Math.round(timeoutMs / 1000)}초)로 중지했습니다`
      : result.aborted
        ? "사용자가 중지했습니다"
        : `종료 코드 ${String(result.exitCode)}`;
    const seconds = (result.durationMs / 1000).toFixed(1);
    const body = result.output.trimEnd();
    return {
      ok: !result.timedOut && !result.aborted && result.exitCode === 0,
      output: `${status}, ${seconds}초\n${body === "" ? "(출력 없음)" : body}`,
    };
  },
};
