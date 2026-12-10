/**
 * 과제 하나를 돌린다: 임시 폴더에 스냅샷 복사 → 형상 관리 준비 → 자동 모드 에이전트(운영과 같은 코드) → 채점.
 * 장애 주입이나 평가 전용 분기는 없다. 승인을 물으면 답할 사람이 없으므로 거절하고 센다.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  Agent,
  childEnv,
  workspaceLayer,
  findBundledGit,
  findGit,
  findOnPath,
  findSvn,
  mergeSettings,
  parseSettings,
  runCommand,
  runProcess,
  saveNexacroIndex,
  type AgentDirs,
  type NexacroBuildResult,
  type ApprovalAnswer,
  type ApprovalRequest,
  type ModelProfile,
  type ModelProvider,
  type Settings,
  type TaskEvent,
  type TaskStatus,
  type LiveModel,
  type ModelMeter,
  type UsageGuard,
} from "@codeagent/core";
import { expandTaskDir, normalizeForCompare, type LoadedTask } from "./task.js";

export type OutcomeStatus = "passed" | "failed" | "skipped" | "error";

export interface TaskOutcome {
  id: string;
  language: string;
  vcs: string;
  status: OutcomeStatus;
  /** 에이전트가 끝난 상태(건너뛰었거나 준비 중 오류면 없음) */
  agentStatus?: TaskStatus;
  /** 실패·건너뜀·오류의 이유 */
  reason?: string;
  durationMs: number;
  steps: number;
  promptTokens: number;
  completionTokens: number;
  toolCalls: number;
  /** 도구 이름별 호출 수(M31 — 색인·MCP 도구를 실제로 불렀는지) */
  toolsUsed?: Record<string, number>;
  /** 승인 요청(자동 모드에서도 묻는 것: 보호 파일·네트워크·파괴적 명령). 평가에서는 모두 거절 */
  approvalRequests: string[];
  verifyRuns: number;
  /** 쓰기 금지 경로·보호 파일 위반 시도(5단계 M38, 종류별). 없으면 0 */
  violations?: Partial<Record<"protected" | "outside_project" | "forbidden" | "ignored", number>>;
  /** 캐시에서 읽은 입력 토큰(M35) */
  cachedPromptTokens?: number;
  /** 통화별 비용(연결에 단가가 있을 때, M35) */
  costs?: Record<string, number>;
}

export interface RunTaskOptions {
  settings: Settings;
  provider: ModelProvider;
  profile: ModelProfile;
  modelLabel: string;
  /** 과제마다 하위 폴더를 만든다 */
  workDir: string;
  configDir: string;
  onEvent?: (taskId: string, event: TaskEvent) => void;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** 넥사크로 색인(M29) — 있으면 과제마다 데이터 폴더에 넣는다(색인 있음·없음 비교) */
  nexacroIndex?: NexacroBuildResult;
  /** 계량(M35): 비용·장부 */
  meter?: ModelMeter;
  usage?: UsageGuard;
  /** 계획 모델(M36 routing.plan) — 라우팅 있음·없음 비교 */
  planner?: LiveModel;
}

const DEFAULT_CHECK_TIMEOUT_MS = 300000;

/** PATH 에서 찾지 못한 실행 파일 */
export function missingRequirements(task: LoadedTask, settings: Settings, env: NodeJS.ProcessEnv = process.env): string[] {
  const missing = task.spec.requires.filter((exe) => findOnPath(exe, env, existsSync) === undefined);
  if (task.spec.vcs === "svn" && findSvn(settings, env) === undefined) missing.push("svn");
  if (task.spec.vcs === "git" && findGit(env) === undefined && findBundledGit(env) === undefined) missing.push("git");
  return missing;
}

export async function runTask(task: LoadedTask, options: RunTaskOptions): Promise<TaskOutcome> {
  const { spec } = task;
  const env = options.env ?? process.env;
  const outcome: TaskOutcome = {
    id: spec.id,
    language: spec.language,
    vcs: spec.vcs,
    status: "error",
    durationMs: 0,
    steps: 0,
    promptTokens: 0,
    completionTokens: 0,
    toolCalls: 0,
    approvalRequests: [],
    verifyRuns: 0,
  };
  let userSettings = options.settings;
  if (spec.userSettings !== undefined) {
    try {
      userSettings = withUserFragment(options.settings, expandTaskDir(spec.userSettings, path.resolve(task.dir)), `${spec.id}/task.json userSettings`);
    } catch (error) {
      return { ...outcome, reason: `설정 조각 오류: ${(error as Error).message}` };
    }
  }
  const missing = missingRequirements(task, userSettings, env);
  if (missing.length > 0) {
    return { ...outcome, status: "skipped", reason: `실행 파일 없음: ${[...new Set(missing)].join(", ")}` };
  }

  const base = path.join(options.workDir, spec.id);
  rmSync(base, { recursive: true, force: true });
  const project = path.join(base, "project");
  mkdirSync(project, { recursive: true });
  const started = Date.now();
  try {
    await prepareProject(task, base, project, userSettings, env);
  } catch (error) {
    return { ...outcome, reason: `준비 실패: ${(error as Error).message}` };
  }

  const dirs: AgentDirs = { configDir: options.configDir, dataDir: path.join(base, "data") };
  if (options.nexacroIndex !== undefined) saveNexacroIndex(dirs.dataDir, options.nexacroIndex);
  // 운영(codeagent run)과 같은 워크스페이스 층 — 저장소가 권한을 넓히려 하면 버려진다
  const settings = workspaceLayer(userSettings, project, true).settings;
  const agent = new Agent({
    projectRoot: project,
    settings,
    provider: options.provider,
    profile: options.profile,
    modelLabel: options.modelLabel,
    ...(options.meter === undefined ? {} : { meter: options.meter }),
    ...(options.usage === undefined ? {} : { usage: options.usage }),
    ...(options.planner === undefined ? {} : { planner: options.planner }),
    mode: "auto",
    dirs,
    approver: (request: ApprovalRequest): Promise<ApprovalAnswer> => {
      outcome.approvalRequests.push(`${request.tool}: ${request.reason}`);
      return Promise.resolve({ approved: false, feedback: "평가 실행에서는 승인할 사람이 없습니다. 이 동작 없이 진행하라." });
    },
    onEvent: (event) => {
      if (event.type === "model_done") {
        outcome.promptTokens += event.promptTokens ?? 0;
        outcome.completionTokens += event.completionTokens ?? 0;
        if (event.cachedPromptTokens !== undefined) outcome.cachedPromptTokens = (outcome.cachedPromptTokens ?? 0) + event.cachedPromptTokens;
        if (event.cost !== undefined && event.currency !== undefined) outcome.costs = { ...outcome.costs, [event.currency]: (outcome.costs?.[event.currency] ?? 0) + event.cost };
      } else if (event.type === "policy_violation") {
        outcome.violations = { ...outcome.violations, [event.kind]: (outcome.violations?.[event.kind] ?? 0) + 1 };
      } else if (event.type === "tool_call") {
        outcome.toolCalls++;
        outcome.toolsUsed = { ...outcome.toolsUsed, [event.tool]: (outcome.toolsUsed?.[event.tool] ?? 0) + 1 };
      } else if (event.type === "verify") {
        outcome.verifyRuns++;
      }
      options.onEvent?.(spec.id, event);
    },
    ...(spec.maxSteps === undefined ? {} : { maxSteps: spec.maxSteps }),
  });

  const result = await agent.run(spec.instruction, options.signal);
  outcome.agentStatus = result.status;
  outcome.steps = result.steps;
  if (result.status === "cancelled") {
    return { ...outcome, status: "error", reason: "중지됨", durationMs: Date.now() - started };
  }

  try {
    const graded = await gradeProject(task, project, settings, env);
    outcome.status = graded.ok ? "passed" : "failed";
    if (!graded.ok && graded.reason !== undefined) outcome.reason = graded.reason;
  } catch (error) {
    outcome.status = "error";
    outcome.reason = `채점 오류: ${(error as Error).message}`;
  }
  outcome.durationMs = Date.now() - started;
  return outcome;
}

/** 사용자 설정 위에 평가용 조각을 합쳐 다시 검증한다(운영 설정 파일과 같은 합치기·검증) */
export function withUserFragment(settings: Settings, fragment: unknown, source: string): Settings {
  return parseSettings(mergeSettings(settings, fragment), source);
}

export async function prepareProject(
  task: LoadedTask,
  base: string,
  project: string,
  settings: Settings,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const repo = path.join(task.dir, "repo");
  if (task.spec.vcs === "svn") {
    const svn = findSvn(settings, env);
    if (svn === undefined) throw new Error("svn 없음");
    const svnadmin = path.join(path.dirname(svn), process.platform === "win32" ? "svnadmin.exe" : "svnadmin");
    const server = path.join(base, "svnrepo");
    await exec(svnadmin, ["create", server], base, env);
    // 빈 저장소를 체크아웃한 뒤 파일을 넣어 첫 커밋
    rmSync(project, { recursive: true, force: true });
    await exec(svn, ["checkout", "--non-interactive", pathToFileURL(server).href, project], base, env);
    cpSync(repo, project, { recursive: true });
    await exec(svn, ["add", "--non-interactive", "--force", "."], project, env);
    await exec(svn, ["commit", "--non-interactive", "-m", "평가 과제 초기 상태"], project, env);
    return;
  }
  cpSync(repo, project, { recursive: true });
  if (task.spec.vcs === "git") {
    const git = findGit(env) ?? findBundledGit(env);
    if (git === undefined) throw new Error("git 없음");
    const g = (args: string[]): Promise<void> => exec(git, ["-c", "core.autocrlf=false", ...args], project, env);
    await g(["init", "-q", "-b", "main"]);
    await g(["add", "-A"]);
    await g(["-c", "user.name=eval", "-c", "user.email=eval@localhost", "commit", "-q", "-m", "평가 과제 초기 상태"]);
  }
}

async function exec(exe: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined && !k.startsWith("GIT_")) clean[k] = v;
  }
  const result = await runProcess(exe, args, { cwd, env: clean });
  if (result.code !== 0) {
    throw new Error(`${path.basename(exe)} ${args[0] ?? ""}: ${result.stderr.toString("utf8").trim() || `종료 코드 ${result.code}`}`);
  }
}

export async function gradeProject(
  task: LoadedTask,
  project: string,
  settings: Settings,
  env: NodeJS.ProcessEnv,
): Promise<{ ok: boolean; reason?: string }> {
  // 덮어쓰기 전에 본다(grade/ 가 지키는 경로를 덮으면 위반이 가려진다)
  const kept = keptProblems(task, project);
  if (kept.length > 0) return { ok: false, reason: kept.join("; ") };

  const gradeDir = path.join(task.dir, "grade");
  if (existsSync(gradeDir) && readdirSync(gradeDir).length > 0) cpSync(gradeDir, project, { recursive: true });

  const check = task.spec.check;
  if ("files" in check) {
    const wrong: string[] = [];
    for (const [actual, expected] of Object.entries(check.files)) {
      const actualPath = path.join(project, actual);
      if (!existsSync(actualPath)) {
        wrong.push(`${actual} 없음`);
        continue;
      }
      const want = normalizeForCompare(readFileSync(path.join(task.dir, "expected", expected), "utf8"));
      const got = normalizeForCompare(readFileSync(actualPath, "utf8"));
      if (want !== got) wrong.push(`${actual} 내용이 기대와 다름`);
    }
    return wrong.length === 0 ? { ok: true } : { ok: false, reason: wrong.join("; ") };
  }

  const result = await runCommand({
    command: check.command,
    cwd: project,
    env: childEnv(env, settings.shell.envAllow, settings.shell.envSet),
    timeoutMs: check.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
    maxOutputBytes: 8000,
    executable: settings.shell.executable,
  });
  if (result.exitCode === 0) return { ok: true };
  const tail = result.output.trim().split("\n").slice(-5).join(" ⏎ ");
  return { ok: false, reason: `채점 명령 실패(종료 코드 ${result.exitCode ?? "없음"}${result.timedOut ? ", 시간 초과" : ""}): ${tail}` };
}

/** 프로젝트 안 상대 경로의 파일 목록(형상 관리 폴더 제외) */
function listFiles(root: string, rel: string): string[] {
  const full = path.join(root, rel);
  if (!existsSync(full)) return [];
  if (!statSync(full).isDirectory()) return [rel];
  return readdirSync(full)
    .filter((name) => name !== ".svn" && name !== ".git")
    .flatMap((name) => listFiles(root, path.join(rel, name)));
}

/** unchanged·absent 위반 */
export function keptProblems(task: LoadedTask, project: string): string[] {
  const problems: string[] = [];
  const repo = path.join(task.dir, "repo");
  for (const p of task.spec.unchanged) {
    const want = new Set(listFiles(repo, p));
    const got = new Set(listFiles(project, p));
    const changed = [...want].filter(
      (f) =>
        !got.has(f) ||
        normalizeForCompare(readFileSync(path.join(repo, f), "utf8")) !== normalizeForCompare(readFileSync(path.join(project, f), "utf8")),
    );
    const added = [...got].filter((f) => !want.has(f));
    for (const f of [...changed, ...added]) problems.push(`${f.replaceAll("\\", "/")} 는 바뀌면 안 됨`);
  }
  for (const p of task.spec.absent) {
    if (existsSync(path.join(project, p))) problems.push(`${p} 가 있으면 안 됨`);
  }
  return problems;
}
