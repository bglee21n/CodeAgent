import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { ProjectFs } from "../fs/project-fs.js";
import { decodeOutput } from "../shell/runner.js";
import { runProcess } from "./exec.js";
import { xmlAttr, xmlBlocks, xmlText } from "./exec.js";
import { listUntracked, projectPaths } from "./paths.js";
import { VcsError, type ChangeKind, type CommitResult, type LogEntry, type StatusEntry, type VcsAdapter, type VcsInfo } from "./types.js";

export interface SvnOptions {
  /** 작업 사본 잠금(E155004)일 때 다시 해 볼 횟수와 간격 */
  lockRetries: number;
  lockRetryDelayMs: number;
}

/** E155004(작업 사본 잠김 — svn-scm 이 status 를 돌리는 중 등)면 잠시 뒤 다시 한다 */
export async function withLockRetry<T>(
  run: () => Promise<T>,
  isLocked: (error: unknown) => boolean,
  options: SvnOptions,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (!isLocked(error) || attempt >= options.lockRetries) throw error;
      await sleep(options.lockRetryDelayMs * (attempt + 1));
    }
  }
}

/**
 * SVN 작업 사본 어댑터(PRD 15.9). 모든 호출에 --non-interactive(비밀번호 프롬프트로 멈추지 않게),
 * 상태·정보·로그는 --xml(UTF-8)로 받는다. diff 는 --internal-diff 로 사용자 설정의 diff-cmd 를 부르지 않는다.
 * changelist 는 건드리지 않는다(svn-scm 이 쓴다).
 */
export class SvnAdapter implements VcsAdapter {
  readonly kind = "svn" as const;

  constructor(
    readonly root: string,
    private readonly fs: ProjectFs,
    private readonly exe: string,
    private readonly env: Record<string, string>,
    private readonly options: SvnOptions,
  ) {}

  private svn(args: string[]): Promise<Buffer> {
    return withLockRetry(
      async () => {
        const [sub = "", ...rest] = args;
        const result = await runProcess(this.exe, [sub, "--non-interactive", ...rest], { cwd: this.fs.root, env: this.env });
        if (result.code !== 0) {
          const stderr = decodeOutput(result.stderr).trim();
          throw new VcsError(`svn ${args[0] ?? ""} 실패: ${stderr.slice(0, 500)}`, stderr);
        }
        return result.stdout;
      },
      (error) => error instanceof VcsError && error.stderr.includes("E155004"),
      this.options,
    );
  }

  /** svn 이 돌려준 경로(작업 폴더 기준 또는 절대) → 프로젝트 기준 */
  private toProject(p: string): string | undefined {
    const rel = path.relative(this.fs.root, path.resolve(this.fs.root, p));
    if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
    return rel === "" ? "." : rel.split(path.sep).join("/");
  }

  private async statusEntries(extra: string[] = []): Promise<{ path: string; item: string; props: string; tree: boolean }[]> {
    const xml = (await this.svn(["status", "--xml", ...extra, "."])).toString("utf8");
    return xmlBlocks(xml, "entry").flatMap(({ open, body }) => {
      const p = xmlAttr(open, "path");
      const wc = /<wc-status[^>]*>/.exec(body)?.[0] ?? "";
      const rel = p === undefined ? undefined : this.toProject(p);
      if (rel === undefined || rel === ".") return [];
      return [{ path: rel, item: xmlAttr(wc, "item") ?? "", props: xmlAttr(wc, "props") ?? "", tree: xmlAttr(wc, "tree-conflicted") === "true" }];
    });
  }

  async status(): Promise<StatusEntry[]> {
    return (await this.statusEntries())
      .map((e) => ({ path: e.path, kind: e.tree ? "conflicted" : svnKind(e.item, e.props) }))
      .filter((e): e is StatusEntry => e.kind !== undefined);
  }

  async diff(paths?: string[]): Promise<string> {
    const status = await this.status();
    const targets = projectPaths(this.fs, paths ?? status.filter((s) => s.kind !== "untracked").map((s) => s.path));
    const untracked = listUntracked(this.fs, status, paths);
    if (targets.length === 0) return untracked;
    return untracked + decodeOutput(await this.svn(["diff", "--internal-diff", "--", ...targets]));
  }

  async log(limit: number): Promise<LogEntry[]> {
    // 작업 사본 경로의 BASE 는 update 전까지 오래된 리비전일 수 있어, URL(HEAD 기준)로 본다
    const url = (await this.info()).branch;
    const xml = (await this.svn(["log", "--xml", "-l", String(limit), url === "" ? "." : url])).toString("utf8");
    return xmlBlocks(xml, "logentry").map(({ open, body }) => ({
      revision: xmlAttr(open, "revision") ?? "",
      author: xmlText(body, "author") ?? "",
      date: xmlText(body, "date") ?? "",
      message: (xmlText(body, "msg") ?? "").trim(),
    }));
  }

  async info(): Promise<VcsInfo> {
    const xml = (await this.svn(["info", "--xml", "."])).toString("utf8");
    const entry = xmlBlocks(xml, "entry")[0];
    return {
      kind: "svn",
      root: this.root,
      branch: xmlText(xml, "url") ?? "",
      revision: entry === undefined ? "" : (xmlAttr(entry.open, "revision") ?? ""),
    };
  }

  async revert(paths: string[]): Promise<string[]> {
    const status = await this.status();
    const versioned = new Set(status.filter((s) => s.kind !== "untracked").map((s) => s.path));
    const targets = projectPaths(this.fs, paths).filter((p) => versioned.has(p));
    if (targets.length === 0) return [];
    await this.svn(["revert", "--", ...targets]);
    return targets;
  }

  async commit(message: string, paths: string[]): Promise<CommitResult> {
    const targets = projectPaths(this.fs, paths);
    if (targets.length === 0) throw new VcsError("커밋할 파일이 없습니다");
    // svn status 는 추적하지 않는 폴더를 폴더 하나로만 알린다 — 자신이나 상위 폴더가 추적 안 함이면 새 파일이다
    const unversioned = new Set((await this.status()).filter((s) => s.kind === "untracked").map((s) => s.path));
    const isNew = (p: string): boolean => {
      const parts = p.split("/");
      return parts.some((_, i) => unversioned.has(parts.slice(0, i + 1).join("/")));
    };
    const added = targets.filter(isNew);
    if (added.length > 0) await this.svn(["add", "--parents", "--", ...added]);
    // 새로 추가된 상위 폴더도 같이 커밋해야 한다. 폴더 안의 다른 변경이 딸려 가지 않게 --depth empty 로 대상만 커밋한다.
    const newDirs = new Set<string>();
    for (const p of added) {
      const parts = p.split("/");
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join("/");
        if (isNew(dir)) newDirs.add(dir);
      }
    }
    const commitTargets = [...[...newDirs].sort(), ...targets];
    // 메시지는 UTF-8 파일로 넘긴다(명령줄은 시스템 코드 페이지로 바뀌어 일부 글자가 깨진다)
    const dir = mkdtempSync(path.join(tmpdir(), "codeagent-svn-"));
    try {
      const file = path.join(dir, "message.txt");
      writeFileSync(file, message, "utf8");
      const out = decodeOutput(await this.svn(["commit", "-F", file, "--encoding", "UTF-8", "--depth", "empty", "--", ...commitTargets]));
      const revision = /(\d+)\D*$/.exec(out.trim())?.[1] ?? "";
      return { revision, added };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  async ignored(): Promise<string[]> {
    return (await this.statusEntries(["--no-ignore"])).filter((e) => e.item === "ignored").map((e) => e.path);
  }
}

function svnKind(item: string, props: string): ChangeKind | undefined {
  switch (item) {
    case "modified":
    case "replaced":
      return "modified";
    case "added":
      return "added";
    case "deleted":
      return "deleted";
    case "unversioned":
      return "untracked";
    case "missing":
      return "missing";
    case "conflicted":
      return "conflicted";
    case "normal":
      return props === "modified" || props === "conflicted" ? "modified" : undefined;
    case "ignored":
    case "external":
    case "none":
      return undefined;
    default:
      return "other";
  }
}
