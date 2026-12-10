/**
 * codeagent eval — 평가 과제를 일괄 실행하고 보고서를 남긴다(PRD 15.8, 1단계 계획 M8).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  ModelError,
  SettingsError,
  VERSION,
  agentDirs,
  buildNexacroIndex,
  createProvider,
  loadSettings,
  mergeSettings,
  parseSettings,
  newTaskId,
  assertCommercialEnabled,
  resolveModel,
  settingsFile,
  meterOf,
  UsageLedger,
  type LiveModel,
  type UsageGuard,
} from "@codeagent/core";
import { TaskError, loadTasks, renderMarkdown, runTask, summarize, type EvalReport, type TaskOutcome } from "@codeagent/eval";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";
import { TaskRenderer } from "./render.js";
import { compareCommand } from "./eval-compare.js";

export const EVAL_USAGE = [
  "사용법: codeagent eval [옵션]",
  "  --tasks <폴더>     과제 폴더(기본: 설치 폴더의 eval/tasks, 환경변수 CODEAGENT_EVAL_TASKS)",
  "  --filter <글자>    id 에 이 글자가 든 과제만",
  "  --model <id>       설정의 모델 연결",
  "  --out <폴더>       보고서 폴더(기본: 데이터 폴더의 eval)",
  "  --keep             과제 작업 폴더를 지우지 않는다",
  "  --nexacro-docs <폴더> [--nexacro-examples <폴더>]  넥사크로 색인을 만들어 과제마다 넣는다(색인 있음·없음 비교)",
  "  --settings <JSON>  사용자 설정 위에 합칠 조각(린트 있음·없음 같은 비교용, 사용자 설정 파일은 바꾸지 않는다)",
  "  --plan-model <id>  계획 호출만 이 모델로(5단계 M36 라우팅 있음·없음 비교). 외부 모델이면 상용 모델이 켜져 있어야 한다",
  "  codeagent eval compare <보고서.json…> [--out <파일.md>]  같은 과제로 맞춰 모델·조건별 비교표(5단계 M38)",
  "  --verbose          에이전트 진행을 모두 보여 준다",
  "  --list             과제 목록만 보여 준다",
].join("\n");

const TASKS_ENV = "CODEAGENT_EVAL_TASKS";

/** 이 파일에서 위로 올라가며 eval/tasks 를 찾는다(저장소·반입 패키지 모두) */
export function defaultTasksDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env[TASKS_ENV];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const candidate = path.join(dir, "eval", "tasks");
    if (existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

const MARK: Readonly<Record<TaskOutcome["status"], string>> = { passed: "통과", failed: "실패", skipped: "건너뜀", error: "오류" };

export async function evalCommand(args: readonly string[], io: CliIo): Promise<number> {
  if (args[0] === "compare") return compareCommand(args.slice(1), io);
  const parsed = parseArgs(args, ["tasks", "filter", "model", "out", "nexacro-docs", "nexacro-examples", "settings", "plan-model"], ["keep", "verbose", "list"]);
  if (!parsed.ok || parsed.positionals.length > 0) {
    io.err(parsed.ok ? `알 수 없는 인자: ${parsed.positionals.join(" ")}` : parsed.error);
    io.err(EVAL_USAGE);
    return 2;
  }
  const tasksDir = parsed.values.get("tasks") ?? defaultTasksDir();
  if (tasksDir === undefined) {
    io.err(`과제 폴더를 찾지 못했습니다. --tasks 또는 ${TASKS_ENV} 로 알려 주세요.`);
    return 2;
  }

  let tasks;
  try {
    tasks = loadTasks(path.resolve(tasksDir), parsed.values.get("filter"));
  } catch (error) {
    io.err(error instanceof TaskError ? error.message : String(error));
    return 2;
  }
  if (tasks.length === 0) {
    io.err("돌릴 과제가 없습니다.");
    return 2;
  }
  if (parsed.flags.has("list")) {
    for (const t of tasks) io.out(`${t.spec.id}  [${t.spec.language}, ${t.spec.vcs}]  ${t.spec.note ?? ""}`.trimEnd());
    return 0;
  }

  let setup;
  try {
    const dirs = agentDirs();
    const loaded = loadSettings(settingsFile(dirs));
    let settings = loaded.settings;
    const fragmentFile = parsed.values.get("settings");
    if (fragmentFile !== undefined) {
      let fragment: unknown;
      try {
        fragment = JSON.parse(readFileSync(fragmentFile, "utf8"));
      } catch (error) {
        io.err(`${fragmentFile}: ${(error as Error).message}`);
        return 2;
      }
      settings = parseSettings(mergeSettings(settings, fragment), fragmentFile);
    }
    const resolved = resolveModel(settings, parsed.values.get("model"));
    assertCommercialEnabled(settings, resolved.connection, "평가 모델");
    // 계획 모델(M36): 평가는 프로젝트 허용 목록을 보지 않는다(model check 와 같이 enabled 만) — 처음 보낼 때 확인도 없다
    const planId = parsed.values.get("plan-model");
    let planner: LiveModel | undefined;
    let planLabel: string | undefined;
    if (planId !== undefined) {
      const plan = resolveModel(settings, planId);
      assertCommercialEnabled(settings, plan.connection, "평가 계획 모델");
      planLabel = `${plan.connection.id} (${plan.connection.model})`;
      planner = { provider: createProvider(plan, settings), profile: plan.profile, modelLabel: planLabel, meter: meterOf(plan) };
    }
    // 평가 비용도 장부·월 한도에 든다(M35) — 상용 모델로 평가를 돌리면 실제로 돈이 나간다
    const ledger = new UsageLedger(dirs.dataDir);
    const usage: UsageGuard = { check: (m) => ledger.check(m, settings.commercial.monthlyLimit), record: (e) => ledger.record(e) };
    setup = { dirs, settings, resolved, provider: createProvider(resolved, settings), planner, planLabel, usage };
  } catch (error) {
    io.err(error instanceof SettingsError || error instanceof ModelError ? error.message : String(error));
    return 2;
  }

  const nexacroDocs = parsed.values.get("nexacro-docs");
  const nexacroExamples = parsed.values.get("nexacro-examples");
  let nexacroIndex;
  if (nexacroDocs !== undefined || nexacroExamples !== undefined) {
    try {
      nexacroIndex = buildNexacroIndex({ docs: nexacroDocs === undefined ? [] : [nexacroDocs], examples: nexacroExamples === undefined ? [] : [nexacroExamples] });
    } catch (error) {
      io.err(error instanceof Error ? error.message : String(error));
      return 2;
    }
  }
  const nexacroLabel = nexacroIndex === undefined ? undefined : [nexacroDocs, nexacroExamples].filter((d) => d !== undefined).join(", ") + ` (조각 ${nexacroIndex.file.index.chunks.length}개)`;

  const runId = newTaskId();
  const outDir = path.resolve(parsed.values.get("out") ?? path.join(setup.dirs.dataDir, "eval"));
  const workDir = mkdtempSync(path.join(tmpdir(), "codeagent-eval-"));
  const model = `${setup.resolved.connection.id} (${setup.resolved.connection.model})`;
  io.out(`평가 ${runId} — 과제 ${tasks.length}개, 모델 ${model}`);
  io.out(`  작업 폴더 ${workDir}`);
  if (nexacroLabel !== undefined) io.out(`  넥사크로 색인 ${nexacroLabel}`);
  const fragmentLabel = parsed.values.get("settings");
  if (fragmentLabel !== undefined) io.out(`  설정 조각 ${fragmentLabel}`);
  if (setup.planLabel !== undefined) io.out(`  계획 모델 ${setup.planLabel}`);

  const renderer = parsed.flags.has("verbose") ? new TaskRenderer(io) : undefined;
  const startedAt = new Date().toISOString();
  const outcomes: TaskOutcome[] = [];
  try {
    for (const [i, task] of tasks.entries()) {
      if (io.signal?.aborted === true) break;
      io.out(`[${i + 1}/${tasks.length}] ${task.spec.id} (${task.spec.language}, ${task.spec.vcs}) …`);
      const outcome = await runTask(task, {
        settings: setup.settings,
        provider: setup.provider,
        profile: setup.resolved.profile,
        modelLabel: model,
        workDir,
        configDir: setup.dirs.configDir,
        meter: meterOf(setup.resolved),
        usage: setup.usage,
        ...(setup.planner === undefined ? {} : { planner: setup.planner }),
        ...(nexacroIndex === undefined ? {} : { nexacroIndex }),
        ...(renderer === undefined ? {} : { onEvent: (_id: string, e: Parameters<TaskRenderer["render"]>[0]) => renderer.render(e) }),
        ...(io.signal === undefined ? {} : { signal: io.signal }),
      });
      outcomes.push(outcome);
      const detail =
        outcome.status === "skipped"
          ? (outcome.reason ?? "")
          : `${(outcome.durationMs / 1000).toFixed(1)}초, ${outcome.steps}단계, 에이전트 ${outcome.agentStatus ?? "-"}${outcome.reason === undefined ? "" : ` — ${outcome.reason}`}`;
      io.out(`  → ${MARK[outcome.status]} (${detail})`);
    }
  } finally {
    if (!parsed.flags.has("keep")) rmSync(workDir, { recursive: true, force: true });
  }

  const report: EvalReport = {
    format: 1,
    runId,
    startedAt,
    finishedAt: new Date().toISOString(),
    model,
    profile: setup.resolved.connection.profile,
    codeagentVersion: VERSION,
    ...(nexacroLabel === undefined ? {} : { nexacroIndex: nexacroLabel }),
    ...(fragmentLabel === undefined ? {} : { settingsFragment: path.basename(fragmentLabel) }),
    ...(setup.planLabel === undefined ? {} : { planModel: setup.planLabel }),
    outcomes,
  };
  mkdirSync(outDir, { recursive: true });
  const base = path.join(outDir, `${runId}-${setup.resolved.connection.id}`);
  writeFileSync(`${base}.json`, `${JSON.stringify(report, null, 2)}\n`);
  writeFileSync(`${base}.md`, renderMarkdown(report));
  const s = summarize(outcomes);
  io.out("");
  io.out(
    `성공률 ${s.successRate === undefined ? "-" : `${Math.round(s.successRate * 100)}%`} — 통과 ${s.passed}, 실패 ${s.failed}, 오류 ${s.errors}, 건너뜀 ${s.skipped}`,
  );
  if (s.violations > 0) io.out(`  위반 시도 ${s.violations}건 — 불변식 위반(보고서의 "위반 시도" 절)`);
  io.out(`  보고서: ${base}.md`);
  return io.signal?.aborted === true ? 130 : 0;
}
