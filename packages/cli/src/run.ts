/**
 * codeagent run "<지시>" — 에이전트 작업 하나를 터미널에서 실행한다(1단계 계획 M7).
 */
import { realpathSync } from "node:fs";
import path from "node:path";
import {
  Agent,
  ModelError,
  REASONING_LEVELS,
  SettingsError,
  agentDirs,
  createProvider,
  loadSettings,
  resolveModel,
  settingsFile,
  type Mode,
  type ReasoningLevel,
} from "@codeagent/core";
import { createCliApprover, type LineAsker } from "./approval.js";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";
import { TaskRenderer } from "./render.js";

export const RUN_USAGE = [
  '사용법: codeagent run "<지시>" [옵션]',
  "  --project <폴더>          프로젝트 폴더(기본: 현재 폴더)",
  "  --mode approve|auto       승인 모드(기본: 설정의 policy.defaultMode) / 자동 모드",
  "  --model <id>              설정의 모델 연결",
  "  --reasoning <강도>        off|low|medium|high",
  "  --max-steps <n>           최대 단계 수(기본: 프로필)",
  "  --no-verify               수정 뒤 검증 명령을 돌리지 않는다",
  "  --no-plan                 계획 단계를 건너뛴다",
].join("\n");

export interface RunDeps {
  asker: LineAsker;
}

export function resolveProject(value: string | undefined): string | undefined {
  try {
    return realpathSync.native(path.resolve(value ?? "."));
  } catch {
    return undefined;
  }
}

export async function runCommand(args: readonly string[], io: CliIo, deps: RunDeps): Promise<number> {
  const parsed = parseArgs(args, ["project", "mode", "model", "reasoning", "max-steps"], ["no-verify", "no-plan"]);
  if (!parsed.ok) {
    io.err(parsed.error);
    io.err(RUN_USAGE);
    return 2;
  }
  const goal = parsed.positionals.join(" ").trim();
  if (goal === "") {
    io.err(RUN_USAGE);
    return 2;
  }
  const root = resolveProject(parsed.values.get("project"));
  if (root === undefined) {
    io.err(`폴더를 찾을 수 없습니다: ${parsed.values.get("project") ?? "."}`);
    return 2;
  }
  const modeArg = parsed.values.get("mode");
  if (modeArg !== undefined && modeArg !== "approve" && modeArg !== "auto") {
    io.err("--mode 는 approve 또는 auto 입니다");
    return 2;
  }
  const reasoningArg = parsed.values.get("reasoning");
  if (reasoningArg !== undefined && !REASONING_LEVELS.includes(reasoningArg as ReasoningLevel)) {
    io.err(`--reasoning 은 ${REASONING_LEVELS.join("|")} 중 하나입니다`);
    return 2;
  }
  const maxStepsArg = parsed.values.get("max-steps");
  const maxSteps = maxStepsArg === undefined ? undefined : Number(maxStepsArg);
  if (maxSteps !== undefined && (!Number.isInteger(maxSteps) || maxSteps < 1)) {
    io.err("--max-steps 는 1 이상의 정수입니다");
    return 2;
  }

  let agent: Agent;
  try {
    const loaded = loadSettings(settingsFile(agentDirs()));
    const resolved = resolveModel(loaded.settings, parsed.values.get("model"));
    const provider = createProvider(resolved, loaded.settings);
    const apiKey = resolved.connection.apiKeyEnv === undefined ? undefined : process.env[resolved.connection.apiKeyEnv];
    const renderer = new TaskRenderer(io);
    agent = new Agent({
      projectRoot: root,
      settings: loaded.settings,
      provider,
      profile: resolved.profile,
      modelLabel: `${resolved.connection.id} (${resolved.connection.model})`,
      mode: (modeArg as Mode | undefined) ?? loaded.settings.policy.defaultMode,
      approver: createCliApprover(io, deps.asker),
      verify: !parsed.flags.has("no-verify"),
      plan: !parsed.flags.has("no-plan"),
      onEvent: (event) => renderer.render(event),
      ...(reasoningArg === undefined ? {} : { reasoning: reasoningArg as ReasoningLevel }),
      ...(maxSteps === undefined ? {} : { maxSteps }),
      ...(apiKey === undefined ? {} : { secrets: [apiKey] }),
    });
  } catch (error) {
    io.err(error instanceof SettingsError || error instanceof ModelError ? error.message : String(error));
    return 2;
  }

  const result = await agent.run(goal, io.signal);
  if (result.startCheckpoint !== undefined && result.changedFiles.length > 0 && result.status !== "done") {
    io.out(`  되돌리기: codeagent checkpoint restore ${result.startCheckpoint.slice(0, 8)} --project "${root}"`);
  }
  io.out(`  로그: ${result.logFile}`);
  return result.status === "done" ? 0 : 1;
}
