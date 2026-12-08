import path from "node:path";
import { EMPTY_TREE } from "../checkpoint/git.js";
import type { ProjectFs } from "../fs/project-fs.js";
import { decodeOutput } from "../shell/runner.js";
import { runProcess } from "./exec.js";
import { VcsError, type ChangeKind, type CommitResult, type LogEntry, type StatusEntry, type VcsAdapter, type VcsInfo } from "./types.js";
import { listUntracked, projectPaths } from "./paths.js";

/**
 * 사용자의 Git 작업 사본 어댑터(PRD 15.9). 사용자 설정은 그대로 두되(커밋 작성자 등),
 * 외부 프로그램을 부르는 길을 막는다: fsmonitor 끔, pager cat, diff 의 외부 도구·textconv 끔, 프롬프트 끔.
 */
export class GitAdapter implements VcsAdapter {
  readonly kind = "git" as const;

  constructor(
    readonly root: string,
    private readonly fs: ProjectFs,
    private readonly exe: string,
    private readonly env: Record<string, string>,
  ) {}

  private async git(args: string[], options: { input?: string; allowExit?: number[] } = {}): Promise<Buffer> {
    const result = await runProcess(
      this.exe,
      [
        "-c", "core.fsmonitor=false",
        "-c", "core.pager=cat",
        "-c", "color.ui=false",
        "-c", "core.quotePath=false",
        "--literal-pathspecs",
        ...args,
      ],
      {
        cwd: this.fs.root,
        env: { ...this.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_PAGER: "cat", LC_ALL: "C" },
        ...(options.input === undefined ? {} : { input: options.input }),
      },
    );
    if (result.code !== 0 && !(result.code !== null && options.allowExit?.includes(result.code) === true)) {
      const stderr = decodeOutput(result.stderr).trim();
      throw new VcsError(`git ${args[0] ?? ""} 실패: ${stderr.slice(0, 500)}`, stderr);
    }
    return result.stdout;
  }

  /** 저장소 루트 기준 경로 → 프로젝트 기준 경로(프로젝트 밖이면 undefined) */
  private toProject(repoRel: string): string | undefined {
    const rel = path.relative(this.fs.root, path.join(this.root, repoRel));
    if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    return rel.split(path.sep).join("/");
  }

  async status(): Promise<StatusEntry[]> {
    const out = (await this.git(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", "."])).toString("utf8");
    const fields = out.split("\0");
    const entries: StatusEntry[] = [];
    for (let i = 0; i < fields.length; i++) {
      const field = fields[i] ?? "";
      if (field.length < 4) continue;
      const xy = field.slice(0, 2);
      const rel = this.toProject(field.slice(3));
      if (xy.startsWith("R") || xy.startsWith("C")) i++; // 다음 칸은 원래 이름
      if (rel === undefined) continue;
      entries.push({ path: rel, kind: gitKind(xy) });
    }
    return entries;
  }

  private async hasHead(): Promise<boolean> {
    const out = await this.git(["rev-parse", "--verify", "--quiet", "HEAD"], { allowExit: [1] });
    return out.toString("utf8").trim() !== "";
  }

  async diff(paths?: string[]): Promise<string> {
    const status = await this.status();
    const targets = projectPaths(this.fs, paths ?? status.filter((s) => s.kind !== "untracked").map((s) => s.path));
    const untracked = listUntracked(this.fs, status, paths);
    let text = "";
    if (targets.length > 0) {
      const base = (await this.hasHead()) ? "HEAD" : EMPTY_TREE;
      text = decodeOutput(await this.git(["diff", "--no-ext-diff", "--no-textconv", "--no-color", base, "--", ...targets]));
    }
    return untracked + text;
  }

  async log(limit: number): Promise<LogEntry[]> {
    if (!(await this.hasHead())) return [];
    const out = (await this.git(["log", `-${limit}`, "--format=%H%x00%an%x00%aI%x00%B%x1e", "--", "."])).toString("utf8");
    return out
      .split("\x1e")
      .map((r) => r.replace(/^\n/, ""))
      .filter((r) => r.trim() !== "")
      .map((r) => {
        const [revision = "", author = "", date = "", message = ""] = r.split("\0");
        return { revision, author, date, message: message.trim() };
      });
  }

  async info(): Promise<VcsInfo> {
    const head = await this.hasHead();
    const branch = (await this.git(["rev-parse", "--abbrev-ref", "HEAD"], { allowExit: [128] })).toString("utf8").trim();
    const revision = head ? (await this.git(["rev-parse", "HEAD"])).toString("utf8").trim() : "";
    return { kind: "git", root: this.root, branch: branch === "" ? "(커밋 없음)" : branch, revision };
  }

  async revert(paths: string[]): Promise<string[]> {
    const status = await this.status();
    const tracked = new Set(status.filter((s) => s.kind !== "untracked").map((s) => s.path));
    const targets = projectPaths(this.fs, paths).filter((p) => tracked.has(p));
    if (targets.length === 0) return [];
    if (!(await this.hasHead())) throw new VcsError("커밋이 없는 저장소라 되돌릴 기준이 없습니다");
    await this.git(["restore", "--source=HEAD", "--staged", "--worktree", "--", ...targets]);
    return targets;
  }

  async commit(message: string, paths: string[]): Promise<CommitResult> {
    const targets = projectPaths(this.fs, paths);
    if (targets.length === 0) throw new VcsError("커밋할 파일이 없습니다");
    const untracked = new Set((await this.status()).filter((s) => s.kind === "untracked").map((s) => s.path));
    const added = targets.filter((p) => untracked.has(p));
    await this.git(["add", "--", ...targets]);
    await this.git(["commit", "--quiet", "-F", "-", "--only", "--", ...targets], { input: message });
    const revision = (await this.git(["rev-parse", "HEAD"])).toString("utf8").trim();
    return { revision, added };
  }

  async ignored(): Promise<string[]> {
    const out = (await this.git(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z", "--", "."])).toString("utf8");
    return out
      .split("\0")
      .filter((p) => p !== "")
      .map((p) => {
        const rel = this.toProject(p);
        return rel !== undefined && p.endsWith("/") ? `${rel}/` : rel;
      })
      .filter((p): p is string => p !== undefined);
  }
}

function gitKind(xy: string): ChangeKind {
  if (xy === "??") return "untracked";
  if (xy.includes("U") || xy === "AA" || xy === "DD") return "conflicted";
  if (xy.startsWith("R")) return "renamed";
  if (xy.includes("D")) return "deleted";
  if (xy.startsWith("A")) return "added";
  if (xy.includes("M") || xy.includes("T")) return "modified";
  return "other";
}
