import { findBundledGit } from "../checkpoint/git.js";
import { CheckpointStore, needsCheckpoint } from "../checkpoint/store.js";
import type { ModelProfile, ReasoningLevel, Settings } from "../config/schema.js";
import { ProjectFs } from "../fs/project-fs.js";
import { ModelError } from "../model/errors.js";
import { callWithTools, toToolDefinition } from "../model/tools.js";
import type { ChatMessage, ModelEvent, ModelProvider } from "../model/types.js";
import { agentDirs, projectDirs, type AgentDirs } from "../paths.js";
import { PolicyGate, type Approver } from "../policy/gate.js";
import type { Classification } from "../policy/grades.js";
import { ProtectedFiles } from "../policy/protected.js";
import type { Mode } from "../policy/table.js";
import { detectSubprojects, displayPath, markerMatcher, ownersOf, type Subproject } from "../project/subprojects.js";
import type { CommandParser } from "../shell/ps-parser.js";
import { FILE_TOOLS } from "../tools/file-tools.js";
import { runCommandTool } from "../tools/shell-tool.js";
import { fail, type AgentTool, type ToolContext, type ToolResult } from "../tools/types.js";
import { VCS_TOOLS } from "../tools/vcs-tools.js";
import { openVcs } from "../vcs/open.js";
import type { VcsAdapter } from "../vcs/types.js";
import { compactMessages, estimateTokens } from "./context.js";
import type { TaskEvent, TaskStatus } from "./events.js";
import { newTaskId, TaskLog } from "./log.js";
import { ACT_INSTRUCTION, PLAN_INSTRUCTION, projectContext, readAgentsMd, SYSTEM_PROMPT } from "./prompt.js";

/**
 * 에이전트 루프(1단계 계획 M7): 목표 → 계획 → 도구 실행 → 결과 확인 → 반복 → 완료 판단.
 * 수정이 있으면 끝내기 전에 언어 프로필의 검증 명령을 돌리고, 실패하면 로그를 붙여 다시 시킨다.
 */
export interface AgentOptions {
  projectRoot: string;
  settings: Settings;
  provider: ModelProvider;
  profile: ModelProfile;
  /** 화면·로그용 모델 이름 */
  modelLabel: string;
  mode: Mode;
  approver: Approver;
  /** 신뢰하지 않은 폴더: read 가 아닌 도구 호출을 모두 거부한다(PRD 7.6) */
  readOnly?: boolean;
  reasoning?: ReasoningLevel;
  dirs?: AgentDirs;
  /** 체크포인트용 git(기본: 동봉 MinGit) */
  gitExe?: string;
  commandParser?: CommandParser;
  /** 수정 뒤 검증 명령 실행(기본 true) */
  verify?: boolean;
  /** 검증 실패 뒤 다시 시킬 횟수(기본 2) */
  verifyRetries?: number;
  /** 계획 단계(기본 true) */
  plan?: boolean;
  /** 프로필의 maxSteps 대신 */
  maxSteps?: number;
  /** 로그에서 가릴 값(API 키 등) */
  secrets?: readonly string[];
  onEvent?: (event: TaskEvent) => void;
}

export interface TaskResult {
  taskId: string;
  status: TaskStatus;
  summary: string;
  steps: number;
  startCheckpoint?: string;
  lastCheckpoint?: string;
  changedFiles: string[];
  logFile: string;
}

const RESPONSE_RESERVE_TOKENS = 4096;
const VERIFY_LOG_CHARS = 4000;
const TOOL_EVENT_CHARS = 2000;

class Cancelled extends Error {}

export class Agent {
  readonly gate: PolicyGate;
  /** 실행 중인 작업의 도구 문맥(설정이 바뀌면 여기의 settings 를 바꾼다) */
  private liveCtx: ToolContext | undefined;
  private readonly emitPolicy: { target: ((e: TaskEvent) => void) | undefined } = { target: undefined };

  constructor(private readonly options: AgentOptions) {
    this.gate = new PolicyGate({
      mode: options.mode,
      protectedFiles: ProtectedFiles.fromSettings(options.settings),
      approver: options.approver,
      readOnly: options.readOnly ?? false,
      onEvent: (event) => this.emitPolicy.target?.({ type: "policy", event }),
    });
  }

  /**
   * 설정이 바뀌었을 때(PRD 7.6): 보호 파일·셸·파일 도구 상한은 다음 도구 호출부터, 승인 대기 중인 호출은
   * 새 정책으로 다시 판정한다. 프로젝트 파일 목록(.agentignore·검색 제외)과 언어 프로필은 다음 작업부터.
   */
  updateSettings(settings: Settings, change: { applied?: string[]; rejected?: string[] } = {}): void {
    if (this.liveCtx !== undefined) this.liveCtx.settings = settings;
    this.emitPolicy.target?.({ type: "config_changed", applied: change.applied ?? [], rejected: change.rejected ?? [] });
    this.gate.setProtectedFiles(ProtectedFiles.fromSettings(settings));
  }

  /** 설정 파일을 다시 읽지 못했을 때 알린다(이전 설정을 그대로 쓴다) */
  reportConfigError(error: string): void {
    this.emitPolicy.target?.({ type: "config_changed", applied: [], rejected: [], error });
  }

  async run(goal: string, signal?: AbortSignal): Promise<TaskResult> {
    const o = this.options;
    const settings = o.settings;
    const taskId = newTaskId();
    const fs = new ProjectFs(o.projectRoot, { files: settings.files });
    const project = projectDirs(o.dirs ?? agentDirs(), fs.root);
    const log = new TaskLog(project.logs, taskId, o.secrets ?? []);
    const emit = (event: TaskEvent): void => {
      if (event.type !== "model_delta" && event.type !== "tool_output") log.write({ event });
      o.onEvent?.(event);
    };
    this.emitPolicy.target = emit;

    // 형상 관리·언어·규칙
    const opened = openVcs(fs, settings);
    if (opened.message !== undefined) emit({ type: "notice", message: opened.message });
    const vcs: VcsAdapter | undefined = opened.adapter;
    if (vcs !== undefined) {
      try {
        fs.addSearchExclude(await vcs.ignored());
      } catch (error) {
        emit({ type: "notice", message: `형상 관리의 무시 목록을 읽지 못했습니다: ${(error as Error).message}` });
      }
    }
    const detected = detectSubprojects(fs, settings);
    let subprojects: Subproject[] = detected.subprojects;
    const isMarker = markerMatcher(settings);
    const agentsMd = readAgentsMd(fs.root);
    if (agentsMd.truncated) emit({ type: "notice", message: "AGENTS.md 가 길어 앞부분만 실었습니다." });

    // 체크포인트
    let checkpoints: CheckpointStore | undefined;
    if (settings.checkpoint.enabled) {
      const gitExe = o.gitExe ?? findBundledGit();
      if (gitExe === undefined) emit({ type: "notice", message: "동봉 MinGit 을 찾지 못해 체크포인트를 끕니다." });
      else {
        checkpoints = await CheckpointStore.open({
          fs,
          gitExe,
          gitDir: project.checkpoints,
          maxFileBytes: settings.checkpoint.maxFileBytes,
        });
      }
    }

    const ctx: ToolContext = {
      fs,
      settings,
      subprojects,
      ...(signal === undefined ? {} : { signal }),
      ...(o.commandParser === undefined ? {} : { commandParser: o.commandParser }),
      ...(vcs === undefined ? {} : { vcs }),
    };
    this.liveCtx = ctx;
    const tools: AgentTool[] = [...FILE_TOOLS, runCommandTool, ...(vcs === undefined ? [] : VCS_TOOLS)] as AgentTool[];
    const toolMap = new Map(tools.map((t) => [t.name, t]));
    const toolTokens = estimateTokens([{ role: "system", content: JSON.stringify(tools.map(toToolDefinition)) }]);

    emit({
      type: "task_started",
      taskId,
      goal,
      project: fs.root,
      mode: this.gate.mode,
      readOnly: this.gate.readOnly,
      model: o.modelLabel,
      vcs: vcs?.kind ?? "없음",
      languages: [...new Set(subprojects.flatMap((sp) => sp.languages))],
      verifyCommands: [...new Set(subprojects.flatMap((sp) => sp.verifyCommands))],
      subprojects,
      detectMs: Math.round(detected.durationMs),
      detectFiles: detected.files,
    });

    let startCheckpoint: string | undefined;
    let lastCheckpoint: string | undefined;
    const changed = new Set<string>();
    let steps = 0;

    const snapshot = async (label: string): Promise<void> => {
      if (checkpoints === undefined) return;
      const result = await checkpoints.snapshot(label);
      lastCheckpoint = result.checkpoint.id;
      startCheckpoint ??= result.checkpoint.id;
      emit({
        type: "checkpoint",
        id: result.checkpoint.id,
        label,
        created: result.created,
        durationMs: result.durationMs,
        skippedLarge: result.skippedLarge.length,
      });
    };

    const finish = (status: TaskStatus, summary: string): TaskResult => {
      const result: TaskResult = {
        taskId,
        status,
        summary,
        steps,
        changedFiles: [...changed].sort(),
        logFile: log.file,
        ...(startCheckpoint === undefined ? {} : { startCheckpoint }),
        ...(lastCheckpoint === undefined ? {} : { lastCheckpoint }),
      };
      emit({
        type: "task_finished",
        status,
        summary,
        steps,
        changedFiles: result.changedFiles,
        ...(startCheckpoint === undefined ? {} : { startCheckpoint }),
        ...(lastCheckpoint === undefined ? {} : { lastCheckpoint }),
      });
      return result;
    };

    const checkCancel = (): void => {
      if (signal?.aborted === true) throw new Cancelled();
    };

    /** 도구 하나: 판정 → 정책 → 체크포인트 → 실행. 모델 호출과 자동 검증이 같은 길을 쓴다. */
    const execute = async (tool: AgentTool, input: unknown, callId: string): Promise<{ result: ToolResult; ran: boolean }> => {
      let classification: Classification;
      try {
        classification = await tool.classify(input, ctx);
      } catch (error) {
        classification = { grade: "destructive", reason: `판정 실패: ${(error as Error).message}` };
      }
      const decision = this.gate.decide(classification);
      emit({
        type: "tool_call",
        step: steps,
        callId,
        tool: tool.name,
        input,
        grade: decision.classification.grade,
        action: decision.action,
        ...(decision.classification.reason === undefined ? {} : { reason: decision.classification.reason }),
      });
      const auth = await this.gate.authorize(
        {
          tool: tool.name,
          input,
          classification,
          ...(tool.preview === undefined ? {} : { preview: () => tool.preview?.(input, ctx) ?? Promise.resolve(undefined) }),
        },
        signal,
      );
      if (!auth.allowed) {
        emit({ type: "tool_denied", callId, tool: tool.name, by: auth.by, ...(auth.feedback === undefined ? {} : { feedback: auth.feedback }) });
        checkCancel();
        const why = auth.feedback === undefined ? "" : ` 이유: ${auth.feedback}`;
        const who = auth.by === "policy" ? "정책이 이 도구 호출을 막았다." : "사용자가 이 도구 호출을 거절했다.";
        return { result: fail(`${who}${why} 다른 방법을 찾거나, 필요하면 답으로 사용자에게 물어라.`), ran: false };
      }
      if (needsCheckpoint(auth.classification.grade)) await snapshot(`단계 ${steps}: ${tool.name}`);
      checkCancel();
      let result: ToolResult;
      try {
        result = await tool.run(input, { ...ctx, onOutput: (text) => emit({ type: "tool_output", callId, text }) });
      } catch (error) {
        result = fail(`도구 실행 오류: ${(error as Error).message}`);
      }
      for (const f of result.changedFiles ?? []) changed.add(f);
      // 마커 파일(package.json 등)이 바뀌면 서브 프로젝트를 다시 찾는다
      if ((result.changedFiles ?? []).some((f) => isMarker(f.slice(f.lastIndexOf("/") + 1)))) {
        subprojects = detectSubprojects(fs, settings).subprojects;
        ctx.subprojects = subprojects;
        emit({ type: "subprojects_changed", subprojects });
      }
      emit({
        type: "tool_result",
        callId,
        tool: tool.name,
        ok: result.ok,
        output: result.output.length > TOOL_EVENT_CHARS ? `${result.output.slice(0, TOOL_EVENT_CHARS)}…` : result.output,
        ...(result.diff === undefined ? {} : { diff: result.diff }),
        ...(result.changedFiles === undefined ? {} : { changedFiles: result.changedFiles }),
      });
      checkCancel();
      return { result, ran: true };
    };

    const modelOptions = (): { signal?: AbortSignal; onEvent: (e: ModelEvent) => void } => ({
      ...(signal === undefined ? {} : { signal }),
      onEvent: (e: ModelEvent) => {
        if (e.type === "content" || e.type === "reasoning") emit({ type: "model_delta", channel: e.type, text: e.delta });
        else emit({ type: "model_retry", reason: e.reason, attempt: e.attempt, format: e.type === "format_retry" });
      },
    });
    const reasoning = o.reasoning === undefined ? {} : { reasoning: o.reasoning };

    try {
      await snapshot(`작업 시작: ${goal.slice(0, 80)}`);

      const messages: ChatMessage[] = [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "system",
          content: projectContext({
            root: fs.root,
            vcs: vcs?.kind ?? "없음",
            subprojects,
            readOnly: this.gate.readOnly,
            ...(agentsMd.text === undefined ? {} : { agentsMd: agentsMd.text }),
          }),
        },
      ];
      if (o.plan ?? true) {
        messages.push({ role: "user", content: `${goal}\n\n${PLAN_INSTRUCTION}` });
        emit({ type: "model_start", step: 0, phase: "plan" });
        const started = Date.now();
        const planned = await o.provider.chat({ messages, ...reasoning }, modelOptions());
        emit({
          type: "model_done",
          step: 0,
          durationMs: Date.now() - started,
          ...(planned.usage === undefined ? {} : { promptTokens: planned.usage.promptTokens, completionTokens: planned.usage.completionTokens }),
        });
        const plan = planned.content.trim();
        emit({ type: "plan", text: plan });
        messages.push({ role: "assistant", content: plan }, { role: "user", content: ACT_INSTRUCTION });
      } else {
        messages.push({ role: "user", content: goal });
      }
      const pinned = messages.length;
      checkCancel();

      const maxSteps = o.maxSteps ?? o.profile.maxSteps;
      const verifyEnabled = o.verify ?? true;
      const verifyRetries = o.verifyRetries ?? 2;
      let verifyAttempts = 0;
      /** 마지막 검증 뒤 바뀐 파일 */
      const editsSinceVerify = new Set<string>();
      /** 마지막 검증에서 실패한 서브 프로젝트와 명령 */
      let lastFailures: { path: string; command: string }[] = [];
      let current = messages;

      while (steps < maxSteps) {
        steps++;
        const budget = Math.max(2048, o.profile.contextBudget - toolTokens - RESPONSE_RESERVE_TOKENS);
        const compacted = compactMessages(current, pinned, budget);
        if (compacted.beforeTokens !== compacted.afterTokens) {
          emit({
            type: "context_compacted",
            beforeTokens: compacted.beforeTokens,
            afterTokens: compacted.afterTokens,
            removedMessages: compacted.removedMessages,
          });
          current = compacted.messages;
        }

        emit({ type: "model_start", step: steps, phase: "act" });
        const started = Date.now();
        const turn = await callWithTools(o.provider, o.profile, { messages: current, tools, ...reasoning }, modelOptions());
        emit({
          type: "model_done",
          step: steps,
          durationMs: Date.now() - started,
          ...(turn.response.usage === undefined
            ? {}
            : { promptTokens: turn.response.usage.promptTokens, completionTokens: turn.response.usage.completionTokens }),
        });
        checkCancel();
        current.push(turn.message);

        if (turn.kind === "tool_calls") {
          if (turn.message.content.trim() !== "") emit({ type: "assistant", text: turn.message.content.trim() });
          for (const call of turn.calls) {
            const tool = toolMap.get(call.name);
            const { result, ran } =
              tool === undefined ? { result: fail(`없는 도구: ${call.name}`), ran: false } : await execute(tool, call.input, call.id);
            if (ran) for (const f of result.changedFiles ?? []) editsSinceVerify.add(f);
            current.push({ role: "tool", toolCallId: call.id, name: call.name, content: result.output });
          }
          continue;
        }

        const answer = turn.text.trim();
        emit({ type: "assistant", text: answer });
        if (!verifyEnabled) return finish("done", answer);
        // 바뀐 파일이 속한 서브 프로젝트 + 지난번에 실패한 서브 프로젝트만 검증한다
        const failedPaths = new Set(lastFailures.map((f) => f.path));
        const targets = [
          ...new Set([...ownersOf(subprojects, editsSinceVerify), ...subprojects.filter((sp) => failedPaths.has(sp.path))]),
        ].filter((sp) => sp.verifyCommands.length > 0);
        if (editsSinceVerify.size === 0 || targets.length === 0) {
          // 검증이 실패한 뒤 고치지 않고 끝내면 성공이 아니다
          if (lastFailures.length > 0) {
            const names = lastFailures.map((f) => `${f.command}(${displayPath(f.path)})`).join(", ");
            return finish("verify_failed", `${answer}\n\n(검증 명령이 실패한 채로 끝났습니다: ${names})`);
          }
          return finish("done", answer);
        }

        // 검증
        verifyAttempts++;
        editsSinceVerify.clear();
        const failures: string[] = [];
        lastFailures = [];
        for (const sp of targets) {
          for (const command of sp.verifyCommands) {
            const input = sp.path === "" ? { command } : { command, cwd: sp.path };
            const { result } = await execute(runCommandTool as AgentTool, input, `verify-${verifyAttempts}`);
            const output = result.output.slice(-VERIFY_LOG_CHARS);
            emit({ type: "verify", command, cwd: sp.path, ok: result.ok, output, attempt: verifyAttempts });
            if (!result.ok) {
              failures.push(`$ ${command}  (폴더 ${displayPath(sp.path)})\n${output}`);
              lastFailures.push({ path: sp.path, command });
            }
          }
        }
        if (failures.length === 0) return finish("done", answer);
        if (verifyAttempts > verifyRetries) {
          return finish("verify_failed", `${answer}\n\n(검증 명령이 여전히 실패합니다 — ${verifyAttempts}번 시도)`);
        }
        current.push({
          role: "user",
          content: `검증 명령이 실패했다. 출력을 보고 원인을 고쳐라. 다 고치면 도구 없이 답하라.\n\n${failures.join("\n\n")}`,
        });
      }
      return finish("max_steps", `최대 단계 수(${maxSteps})에 닿아 멈췄습니다.`);
    } catch (error) {
      if (error instanceof Cancelled || signal?.aborted === true || (error instanceof ModelError && error.code === "aborted")) {
        return finish("cancelled", "사용자가 중지했습니다.");
      }
      const message = error instanceof ModelError ? `모델 오류(${error.code}): ${error.message}` : (error as Error).message;
      return finish("failed", message);
    } finally {
      this.emitPolicy.target = undefined;
      this.liveCtx = undefined;
    }
  }
}
