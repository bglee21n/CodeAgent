/**
 * 규칙 후보 반영(4단계 M30). 작업 밖의 별도 경로다 — 작업 중 모델의 AGENTS.md 편집(보호 파일 → 늘 승인)과 섞지 않는다.
 * - 기본: 파일 도구(edit_file·write_file)를 정책 관문(승인 모드, 보호 파일)으로 지나게 해 diff 승인을 받는다.
 *   AGENTS.md 는 기본 보호 파일이라 등급이 write_protected 가 되어 늘 묻는다.
 * - 자동(사용자 범위 agentsMd.autoApplyAdditions, 충돌 없는 추가만): 승인 없이 같은 도구로 쓰고 diff 를 돌려준다.
 * 쓰기 전에 체크포인트를 찍는다(켜져 있을 때). 후보를 만든 뒤 파일이 바뀌었으면 지금 내용에 다시 더한다.
 */
import { existsSync } from "node:fs";
import { findBundledGit } from "../checkpoint/git.js";
import { CheckpointStore } from "../checkpoint/store.js";
import type { Settings } from "../config/schema.js";
import { ProjectFs } from "../fs/project-fs.js";
import { projectDirs, type AgentDirs } from "../paths.js";
import { PolicyGate, type Approver } from "../policy/gate.js";
import { ProtectedFiles } from "../policy/protected.js";
import { detectSubprojects } from "../project/subprojects.js";
import { readAgentsMdAt } from "../project/agents-md.js";
import { editFileTool, writeFileTool } from "../tools/file-tools.js";
import type { ToolContext } from "../tools/types.js";
import { addRule, agentsMdFile, hasRule, type RuleCandidate, type RuleTarget } from "./candidates.js";

/** 규칙을 넣을 수 있는 곳: 루트 + 서브 프로젝트. .agentignore 대상 AGENTS.md 는 뺀다 */
export function ruleTargets(fs: ProjectFs, settings: Settings): RuleTarget[] {
  const subs = detectSubprojects(fs, settings).subprojects;
  const dirs = [{ dir: "", languages: subs.find((s) => s.path === "")?.languages ?? [] }, ...subs.filter((s) => s.path !== "").map((s) => ({ dir: s.path, languages: s.languages }))];
  return dirs.flatMap((d) => {
    const read = readAgentsMdAt(fs, d.dir);
    if (read.kind === "ignored") return [];
    return [{ ...d, ...(read.kind === "ok" ? { text: read.text } : {}) }];
  });
}

export interface ApplyRuleContext {
  projectRoot: string;
  settings: Settings;
  dirs: AgentDirs;
  approver: Approver;
  gitExe?: string;
}

export interface ApplyRuleResult {
  status: "applied" | "rejected" | "duplicate" | "failed";
  file: string;
  diff?: string;
  /** 반영 전 체크포인트 */
  checkpoint?: string;
  message?: string;
}

export async function applyRuleCandidate(
  ctx: ApplyRuleContext,
  candidate: RuleCandidate,
  options: { toRoot?: boolean; auto?: boolean; signal?: AbortSignal } = {},
): Promise<ApplyRuleResult> {
  const settings = ctx.settings;
  const fs = new ProjectFs(ctx.projectRoot, { files: settings.files });
  const file = options.toRoot === true ? agentsMdFile("") : candidate.file;
  const dir = file === agentsMdFile("") ? "" : file.slice(0, -"/AGENTS.md".length);
  const read = readAgentsMdAt(fs, dir);
  if (read.kind === "ignored") return { status: "failed", file, message: ".agentignore 대상이라 쓰지 않습니다" };
  const before = read.kind === "ok" ? read.text : undefined;
  if (before !== undefined && hasRule(before, candidate.rule)) return { status: "duplicate", file, message: "이미 같은 규칙이 있습니다" };
  const after = addRule(before, candidate.heading, candidate.rule);

  let checkpoint: string | undefined;
  if (settings.checkpoint.enabled) {
    const gitExe = ctx.gitExe ?? findBundledGit();
    if (gitExe !== undefined) {
      const store = await CheckpointStore.open({ fs, gitExe, gitDir: projectDirs(ctx.dirs, fs.root).checkpoints, maxFileBytes: settings.checkpoint.maxFileBytes });
      checkpoint = (await store.snapshot(`규칙 반영: ${candidate.rule.slice(0, 60)}`)).checkpoint.id;
    }
  }

  const toolCtx: ToolContext = { fs, settings };
  const exists = before !== undefined && existsSync(fs.resolve(file, "read").abs);
  const run = exists
    ? { tool: editFileTool, input: { path: file, old_text: before, new_text: after } }
    : { tool: writeFileTool, input: { path: file, content: after } };
  const tool = run.tool as typeof editFileTool | typeof writeFileTool;
  const input = run.input as never;

  if (options.auto !== true) {
    const gate = new PolicyGate({ mode: "approve", protectedFiles: ProtectedFiles.fromSettings(settings), approver: ctx.approver, idPrefix: `rule-${candidate.id.slice(0, 8)}-` });
    const classification = await tool.classify(input, toolCtx);
    const auth = await gate.authorize(
      {
        tool: tool.name,
        input,
        classification: { ...classification, alwaysAsk: true, reason: `AGENTS.md 규칙 추가: ${candidate.rule}` },
        preview: () => tool.preview?.(input, toolCtx) ?? Promise.resolve(undefined),
        proposal: () => tool.proposal?.(input, toolCtx) ?? Promise.resolve(undefined),
      },
      options.signal,
    );
    if (!auth.allowed) return { status: "rejected", file, ...(checkpoint === undefined ? {} : { checkpoint }) };
  }
  const result = await tool.run(input, toolCtx);
  if (!result.ok) return { status: "failed", file, message: result.output, ...(checkpoint === undefined ? {} : { checkpoint }) };
  return { status: "applied", file, ...(result.diff === undefined ? {} : { diff: result.diff }), ...(checkpoint === undefined ? {} : { checkpoint }) };
}
