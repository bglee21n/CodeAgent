import path from "node:path";
import { z } from "zod";
import type { Settings } from "../config/schema.js";
import { agentDirs } from "../paths.js";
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

const RunCommandInput = z.strictObject({
  command: z.string().min(1).describe("PowerShell 명령 한 줄. 작업 폴더는 프로젝트 루트다"),
  timeout_seconds: z.int().positive().optional().describe("제한 시간(초). 생략하면 설정의 기본값"),
});
type RunCommandInput = z.infer<typeof RunCommandInput>;

export const runCommandTool: AgentTool<RunCommandInput> = {
  name: "run_command",
  description:
    "프로젝트 루트에서 PowerShell 명령을 실행하고 출력과 종료 코드를 돌려준다. 테스트·빌드·린트 같은 검증 명령에 쓴다. " +
    "파일 읽기·검색·수정은 전용 도구를 쓴다. 명령을 ; | 로 잇거나 변수를 쓰면 사용자 승인이 필요하다.",
  input: RunCommandInput,
  async classify(input, ctx) {
    const parser = ctx.commandParser ?? defaultParser(ctx.settings);
    const parsed = await parser.parse(input.command, ctx.signal);
    return classifyParsed(parsed, { fs: ctx.fs, verifyCommands: ctx.verifyCommands ?? [] });
  },
  async run(input, ctx: ToolContext) {
    const shell = ctx.settings.shell;
    const timeoutMs = Math.min((input.timeout_seconds ?? shell.defaultTimeoutMs / 1000) * 1000, shell.maxTimeoutMs);
    let result;
    try {
      const jobHelper = await ensureJobHelper(path.join(agentDirs().dataDir, "bin"), shell.executable);
      result = await runCommand({
        command: input.command,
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
