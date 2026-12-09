import { z } from "zod";
import { operationGrade, VcsError, type VcsOperation } from "../vcs/types.js";
import { fail, type AgentTool, type ToolContext, type ToolResult } from "./types.js";

const MAX_DIFF_CHARS = 30000;

function grade(op: VcsOperation, ctx: ToolContext) {
  return operationGrade(ctx.vcs?.kind ?? "git", op, ctx.settings.vcs.svnServerQueries);
}

async function withVcs(ctx: ToolContext, run: (vcs: NonNullable<ToolContext["vcs"]>) => Promise<ToolResult>): Promise<ToolResult> {
  if (ctx.vcs === undefined) return fail("이 프로젝트는 형상 관리(Git·SVN) 작업 사본이 아니거나, 형상 관리 도구가 꺼져 있습니다.");
  try {
    return await run(ctx.vcs);
  } catch (error) {
    if (error instanceof VcsError) return fail(error.message);
    throw error;
  }
}

const KIND_LABEL: Readonly<Record<string, string>> = {
  modified: "수정",
  added: "추가",
  deleted: "삭제",
  untracked: "새 파일(추적 안 함)",
  renamed: "이름 바꿈",
  conflicted: "충돌",
  missing: "없어짐",
  other: "기타",
};

const Empty = z.strictObject({});

export const vcsStatusTool: AgentTool<z.infer<typeof Empty>> = {
  name: "vcs_status",
  description: "형상 관리(Git·SVN) 작업 사본에서 프로젝트 안의 바뀐 파일 목록을 본다.",
  input: Empty,
  classify: (_input, ctx) => ({ grade: grade("status", ctx) }),
  run: (_input, ctx) =>
    withVcs(ctx, async (vcs) => {
      const entries = await vcs.status();
      const visible = entries.filter((e) => !ctx.fs.isAgentIgnored(e.path));
      const lines = visible.map((e) => `${KIND_LABEL[e.kind] ?? e.kind}\t${e.path}`);
      return { ok: true, output: lines.length === 0 ? `바뀐 파일 없음(${vcs.kind})` : `${vcs.kind} 상태:\n${lines.join("\n")}` };
    }),
};

const DiffInput = z.strictObject({
  paths: z.array(z.string()).optional().describe("볼 파일들. 생략하면 바뀐 파일 전부"),
});

export const vcsDiffTool: AgentTool<z.infer<typeof DiffInput>> = {
  name: "vcs_diff",
  description: "마지막 커밋(Git HEAD, SVN BASE)과 지금 파일의 차이를 본다. .agentignore 대상은 빠진다.",
  input: DiffInput,
  classify: (_input, ctx) => ({ grade: grade("diff", ctx) }),
  run: (input, ctx) =>
    withVcs(ctx, async (vcs) => {
      const diff = await vcs.diff(input.paths);
      if (diff.trim() === "") return { ok: true, output: "차이 없음" };
      const clipped = diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n… (diff ${diff.length - MAX_DIFF_CHARS}자 생략)` : diff;
      return { ok: true, output: clipped };
    }),
};

const LogInput = z.strictObject({
  limit: z.int().min(1).max(50).optional().describe("최근 몇 개(기본 10)"),
});

export const vcsLogTool: AgentTool<z.infer<typeof LogInput>> = {
  name: "vcs_log",
  description: "프로젝트 폴더의 최근 커밋 기록을 본다.",
  input: LogInput,
  classify: (_input, ctx) => ({ grade: grade("log", ctx) }),
  run: (input, ctx) =>
    withVcs(ctx, async (vcs) => {
      const entries = await vcs.log(input.limit ?? 10);
      if (entries.length === 0) return { ok: true, output: "커밋 기록 없음" };
      const lines = entries.map((e) => `${e.revision.slice(0, 10)} ${e.date.slice(0, 10)} ${e.author}: ${e.message.split("\n")[0] ?? ""}`);
      return { ok: true, output: lines.join("\n") };
    }),
};

const PathsInput = z.strictObject({
  paths: z.array(z.string()).min(1).describe("대상 파일들"),
});

export const vcsRevertTool: AgentTool<z.infer<typeof PathsInput>> = {
  name: "vcs_revert",
  description: "파일을 마지막 커밋 상태로 되돌린다(작업 사본 변경을 버린다). 사용자 승인이 필요하다.",
  input: PathsInput,
  classify: (input, ctx) => ({ grade: grade("revert", ctx), paths: input.paths, reason: "작업 사본 되돌리기" }),
  run: (input, ctx) =>
    withVcs(ctx, async (vcs) => {
      const reverted = await vcs.revert(input.paths);
      return reverted.length === 0
        ? fail("되돌릴 파일이 없습니다(추적하지 않는 파일이거나 프로젝트 밖·.agentignore 대상).")
        : { ok: true, output: `되돌림: ${reverted.join(", ")}`, changedFiles: reverted };
    }),
};

const CommitInput = z.strictObject({
  message: z.string().min(1).describe("커밋 메시지"),
  paths: z.array(z.string()).min(1).describe("커밋할 파일들(새 파일은 먼저 추가한다)"),
});

export const vcsCommitTool: AgentTool<z.infer<typeof CommitInput>> = {
  name: "vcs_commit",
  description: "파일을 커밋한다. SVN 은 곧바로 서버에 반영된다. 사용자 승인이 필요하다.",
  input: CommitInput,
  classify: (input, ctx) => ({
    grade: grade("commit", ctx),
    paths: input.paths,
    reason: ctx.vcs?.kind === "svn" ? "원격 반영(SVN 커밋)" : "커밋",
  }),
  run: (input, ctx) =>
    withVcs(ctx, async (vcs) => {
      const result = await vcs.commit(input.message, input.paths);
      const added = result.added.length > 0 ? ` (새로 추가: ${result.added.join(", ")})` : "";
      return { ok: true, output: `커밋함: ${result.revision}${added}` };
    }),
};

export const VCS_TOOLS = [vcsStatusTool, vcsDiffTool, vcsLogTool, vcsRevertTool, vcsCommitTool] as const;
