import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProjectFs } from "../fs/project-fs.js";
import type { Grade } from "../policy/grades.js";
import { GitError, GitRunner } from "./git.js";

/**
 * 체크포인트(PRD 15.4·1단계 계획 M5): 프로젝트 밖 그림자 Git 저장소에 도구가 파일을 바꾸기 전 상태를 커밋한다.
 *
 * - 대상은 에이전트가 보는 파일 그대로다(ProjectFs.walk: .agentignore·검색 제외·.git/.svn 등 금지 이름 제외)
 *   에 크기 상한을 더한 것. 프로젝트의 .gitignore 부정 규칙(!)으로 막힌 파일이 들어오는 일이 없게
 *   Git 의 무시 규칙이 아니라 이 목록을 직접 넘긴다.
 * - 커밋은 refs/heads/main 하나에 일렬로 쌓는다. 바뀐 것이 없으면 새 커밋을 만들지 않는다.
 * - 복원은 먼저 현재 상태를 "복원 전" 체크포인트로 남긴 뒤(복원도 되돌릴 수 있게) 대상의 파일을 쓰고,
 *   대상 뒤에 생긴 파일을 지운다.
 * - 검색 제외(.gitignore·svn:ignore·files.searchExclude)에 든 파일은 평소 대상이 아니지만, 파일 도구가 고치거나
 *   만들려는 파일이면 그 직전 스냅숏부터 늘 넣는다(고정 파일, PRD 15.4·9장 — 에이전트가 고친 파일은 되돌린다).
 *   고정한 체크포인트를 저장소 안 목록(pinned.json)에 적어, 고정 전 체크포인트로 복원할 때는 그 파일을 지우지 않는다
 *   (그때 있었는지 모르므로 그대로 둔다). 셸 명령이 검색 제외 폴더(dist·node_modules 등)에 만든 변화는 되돌리지 않는다.
 */

export interface Checkpoint {
  id: string;
  tree: string;
  label: string;
  time: Date;
}

export interface SnapshotResult {
  checkpoint: Checkpoint;
  /** 바뀐 것이 있어 새로 만들었는가 */
  created: boolean;
  /** 크기 상한을 넘어 빠진 파일(복원되지 않는다) */
  skippedLarge: string[];
  durationMs: number;
}

export interface RestoreResult {
  /** 복원 직전 상태 */
  safety: Checkpoint;
  /** 복원한 체크포인트 */
  target: Checkpoint;
  /** 대상 뒤에 생겨 지운 파일 */
  deleted: string[];
  /** 대상에서 다시 쓴 파일 수 */
  written: number;
}

export interface CheckpointStoreOptions {
  fs: ProjectFs;
  gitExe: string;
  /** 그림자 저장소 폴더(projectDirs().checkpoints) */
  gitDir: string;
  /** 이보다 큰 파일은 넣지 않는다 */
  maxFileBytes: number;
}

const REF = "refs/heads/main";
/** 고정 파일 목록: 상대 경로 → 처음 넣은 체크포인트 id */
const PINNED_FILE = "codeagent-pinned.json";

/** 셸 명령·파일 수정처럼 파일을 바꿀 수 있는 등급은 실행 전에 체크포인트를 만든다 */
export function needsCheckpoint(grade: Grade): boolean {
  return grade !== "read";
}

/**
 * 그림자 저장소의 색인·ref 를 바꾸는 일은 저장소마다 한 줄로 세운다. 요청마다 저장소를 새로 열고(서버) 작업도 따로 열므로
 * 인스턴스가 아니라 저장소 경로로 묶는다 — 겹치면 git 이 index.lock 으로 실패한다(작업 끝의 파일별 줄 수 ↔ 되돌리기).
 */
const queues = new Map<string, Promise<unknown>>();

function exclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const run = (queues.get(key) ?? Promise.resolve()).then(fn, fn);
  const tail = run.then(
    () => undefined,
    () => undefined,
  );
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

export class CheckpointStore {
  private constructor(
    private readonly git: GitRunner,
    private readonly options: CheckpointStoreOptions,
  ) {}

  private locked<T>(fn: () => Promise<T>): Promise<T> {
    return exclusive(path.resolve(this.options.gitDir).toLowerCase(), fn);
  }

  static async open(options: CheckpointStoreOptions): Promise<CheckpointStore> {
    const git = new GitRunner({
      gitExe: options.gitExe,
      gitDir: options.gitDir,
      workTree: options.fs.root,
      scratchDir: path.join(options.gitDir, "..", "git-scratch"),
    });
    const store = new CheckpointStore(git, options);
    if (!existsSync(path.join(options.gitDir, "HEAD"))) {
      await git.run(["init", "--quiet", "--bare", "--initial-branch=main", options.gitDir], { omitEnv: ["GIT_DIR", "GIT_WORK_TREE"] });
    }
    return store;
  }

  private get pinnedFile(): string {
    return path.join(this.options.gitDir, PINNED_FILE);
  }

  /** 고정 파일(검색 제외지만 파일 도구가 건드린 파일) */
  private pinned(): Record<string, string> {
    try {
      const value: unknown = JSON.parse(readFileSync(this.pinnedFile, "utf8"));
      if (typeof value !== "object" || value === null || Array.isArray(value)) return {};
      return Object.fromEntries(Object.entries(value).filter((e): e is [string, string] => typeof e[1] === "string"));
    } catch {
      return {};
    }
  }

  private savePinned(pinned: Record<string, string>): void {
    mkdirSync(this.options.gitDir, { recursive: true });
    const tmp = `${this.pinnedFile}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(pinned, null, 2)}\n`, "utf8");
    renameSync(tmp, this.pinnedFile);
  }

  /** 스냅숏 대상 파일(상대 경로)과 크기 상한으로 빠진 파일. extra 는 검색 제외여도 넣는다(있는 파일만) */
  private collect(extra: Iterable<string> = Object.keys(this.pinned())): { files: string[]; skippedLarge: string[] } {
    const files: string[] = [];
    const skippedLarge: string[] = [];
    const take = (rel: string, abs: string): void => {
      let size: number;
      try {
        const stat = statSync(abs);
        if (!stat.isFile()) return;
        size = stat.size;
      } catch {
        return;
      }
      if (size > this.options.maxFileBytes) skippedLarge.push(rel);
      else files.push(rel);
    };
    const seen = new Set<string>();
    for (const entry of this.options.fs.walk()) {
      seen.add(entry.rel);
      take(entry.rel, entry.abs);
    }
    for (const rel of extra) {
      if (seen.has(rel) || this.options.fs.isAgentIgnored(rel)) continue;
      seen.add(rel);
      take(rel, path.join(this.options.fs.root, ...rel.split("/")));
    }
    return { files, skippedLarge };
  }

  private async head(): Promise<string | undefined> {
    const result = await this.git.run(["rev-parse", "--verify", "--quiet", REF], { allowExit: [1] });
    const id = result.stdout.toString("utf8").trim();
    return id === "" ? undefined : id;
  }

  /** 현재 상태를 트리로 만든다(커밋하지 않는다). 색인은 그림자 저장소의 것을 다시 쓴다(stat 캐시로 빠르다). */
  private async writeTree(files: string[]): Promise<string> {
    const tracked = (await this.git.run(["ls-files", "-z"])).stdout.toString("utf8").split("\0").filter((p) => p !== "");
    const keep = new Set(files);
    const gone = tracked.filter((p) => !keep.has(p));
    if (gone.length > 0) {
      await this.git.run(["rm", "--cached", "--quiet", "--ignore-unmatch", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        input: gone.join("\0"),
      });
    }
    if (files.length > 0) {
      await this.git.run(["add", "--force", "--pathspec-from-file=-", "--pathspec-file-nul"], { input: files.join("\0") });
    }
    return (await this.git.text(["write-tree"])).trim();
  }

  /**
   * 지금 상태를 커밋한다. pin: 곧 고칠·만들 파일(프로젝트 기준 상대 경로). 검색 제외에 든 파일이면 고정해서
   * 이번 스냅숏부터 늘 넣는다(아직 없는 파일도 고정한다 — 이 체크포인트로 복원하면 그 파일을 지운다).
   */
  snapshot(label: string, pin: readonly string[] = []): Promise<SnapshotResult> {
    return this.locked(() => this.snapshotNow(label, pin));
  }

  private async snapshotNow(label: string, pin: readonly string[] = []): Promise<SnapshotResult> {
    const started = Date.now();
    const pinned = this.pinned();
    const walked = new Set([...this.options.fs.walk()].map((e) => e.rel));
    const newPins = [...new Set(pin)].filter((rel) => rel !== "" && pinned[rel] === undefined && !walked.has(rel) && !this.options.fs.isAgentIgnored(rel));
    const { files, skippedLarge } = this.collect([...Object.keys(pinned), ...newPins]);
    const tree = await this.writeTree(files);
    const parent = await this.head();
    // 새로 고정한 파일이 있으면 트리가 같아도 커밋을 만든다(고정 시점이 되는 체크포인트)
    if (parent !== undefined && newPins.length === 0) {
      const parentTree = (await this.git.text(["rev-parse", `${parent}^{tree}`])).trim();
      if (parentTree === tree) {
        const checkpoint = await this.get(parent);
        return { checkpoint, created: false, skippedLarge, durationMs: Date.now() - started };
      }
    }
    const args = ["commit-tree", tree, "-F", "-", ...(parent === undefined ? [] : ["-p", parent])];
    const id = (await this.git.run(args, { input: label })).stdout.toString("utf8").trim();
    await this.git.run(["update-ref", REF, id]);
    if (newPins.length > 0) this.savePinned({ ...pinned, ...Object.fromEntries(newPins.map((rel) => [rel, id])) });
    return { checkpoint: await this.get(id), created: true, skippedLarge, durationMs: Date.now() - started };
  }

  async get(id: string): Promise<Checkpoint> {
    const [first] = await this.log([id, "-1"]);
    if (first === undefined) throw new Error(`체크포인트가 없습니다: ${id}`);
    return first;
  }

  /** 최근 것부터 */
  async list(limit = 50): Promise<Checkpoint[]> {
    if ((await this.head()) === undefined) return [];
    return this.log([REF, `-${limit}`]);
  }

  private async log(args: string[]): Promise<Checkpoint[]> {
    const text = await this.git.text(["log", "--format=%H%x00%T%x00%ct%x00%B%x1e", ...args]);
    return text
      .split("\x1e")
      .map((r) => r.replace(/^\n/, ""))
      .filter((r) => r.trim() !== "")
      .map((record) => {
        const [id = "", tree = "", ct = "0", body = ""] = record.split("\0");
        return { id, tree, label: body.trim(), time: new Date(Number(ct) * 1000) };
      });
  }

  /** 두 체크포인트 사이의 diff(from → to). to 를 빼면 현재 상태와 비교한다. */
  async diff(from: string, to?: string, options: { stat?: boolean } = {}): Promise<string> {
    const target = to ?? (await this.currentTree());
    const args = ["diff-tree", "-r", "--no-color", "--no-ext-diff", "--no-textconv", "-M", options.stat === true ? "--stat" : "-p"];
    return this.git.text([...args, from, target]);
  }

  /** 파일마다 더한·뺀 줄 수(from → to, to 를 빼면 현재 상태). 이진 파일은 binary */
  async numstat(from: string, to?: string): Promise<Array<{ path: string; added: number; removed: number; binary: boolean }>> {
    const target = to ?? (await this.currentTree());
    const out = await this.git.run(["diff-tree", "-r", "-z", "--no-renames", "--numstat", from, target]);
    const fields = out.stdout.toString("utf8").split("\0").filter((f) => f !== "");
    return fields.map((f) => {
      const [added = "0", removed = "0", ...rest] = f.split("\t");
      const binary = added === "-";
      return { path: rest.join("\t"), added: binary ? 0 : Number(added), removed: binary ? 0 : Number(removed), binary };
    });
  }

  /**
   * 파일 하나만 체크포인트 때로 되돌린다(UI 2단계 "이 파일만 되돌리기"). 그때 없던 파일이면 지운다.
   * 되돌리기 전 상태는 새 체크포인트로 남긴다. 고정 전 체크포인트에 없는 고정 파일은 지우지 않는다(restore 와 같다).
   */
  /** 지금 상태의 트리(커밋하지 않는다) */
  private currentTree(): Promise<string> {
    return this.locked(() => this.writeTree(this.collect().files));
  }

  restoreFile(id: string, rel: string): Promise<{ safety: Checkpoint; action: "written" | "deleted" | "kept" }> {
    return this.locked(() => this.restoreFileNow(id, rel));
  }

  private async restoreFileNow(id: string, rel: string): Promise<{ safety: Checkpoint; action: "written" | "deleted" | "kept" }> {
    const target = await this.get(id);
    const safety = (await this.snapshotNow(`복원 전(${rel})`)).checkpoint;
    const abs = path.join(this.options.fs.root, ...rel.split("/"));
    const bytes = await this.file(target.id, rel);
    if (bytes !== undefined) {
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, bytes);
      return { safety, action: "written" };
    }
    const pinnedAt = this.pinned()[rel];
    if (pinnedAt !== undefined && !(await this.isAncestor(pinnedAt, target.id))) return { safety, action: "kept" };
    if (existsSync(abs)) rmSync(abs);
    return { safety, action: "deleted" };
  }

  /** a 가 b 이거나 b 의 조상인가(체크포인트는 일렬이다) */
  private async isAncestor(a: string, b: string): Promise<boolean> {
    if (a === b) return true;
    try {
      await this.git.run(["merge-base", "--is-ancestor", a, b]);
      return true;
    } catch (error) {
      if (error instanceof GitError && (error.code === 1 || error.code === 128)) return false;
      throw error;
    }
  }

  /** 체크포인트에 있던 파일 내용(없거나 대용량으로 빠졌으면 undefined). rel 은 '/' 구분 상대 경로 */
  async file(id: string, rel: string): Promise<Buffer | undefined> {
    const result = await this.git.run(["cat-file", "blob", `${id}:${rel}`], { allowExit: [128] });
    return result.stdout.length === 0 && result.stderr !== "" ? undefined : result.stdout;
  }

  restore(id: string): Promise<RestoreResult> {
    return this.locked(() => this.restoreNow(id));
  }

  private async restoreNow(id: string): Promise<RestoreResult> {
    const target = await this.get(id);
    const safety = (await this.snapshotNow(`복원 전(${target.label.split("\n")[0] ?? ""})`)).checkpoint;
    const changes = await this.git.run(["diff-tree", "-r", "-z", "--no-renames", "--name-status", safety.id, target.id]);
    const fields = changes.stdout.toString("utf8").split("\0").filter((p) => p !== "");
    const deleted: string[] = [];
    let written = 0;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i] === "D") deleted.push(fields[i + 1] ?? "");
      else written++;
    }
    // 고정 전 체크포인트에는 고정 파일이 없다 — 그때 있었는지 모르므로 지우지 않고 지금 내용 그대로 둔다
    const pinned = this.pinned();
    const keep: { rel: string; bytes: Buffer }[] = [];
    for (const rel of deleted) {
      const pinnedAt = pinned[rel];
      if (pinnedAt === undefined || (await this.isAncestor(pinnedAt, target.id))) continue;
      const bytes = await this.file(safety.id, rel);
      if (bytes !== undefined) keep.push({ rel, bytes });
    }
    // 색인 = 복원 전 스냅숏이므로, 대상 트리로 바꾸면 Git 이 바뀐 파일만 쓰고 뒤에 생긴 파일(과 빈 폴더)을 지운다.
    await this.git.run(["read-tree", "--reset", "-u", target.id]);
    for (const { rel, bytes } of keep) {
      const abs = path.join(this.options.fs.root, ...rel.split("/"));
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, bytes);
    }
    const kept = new Set(keep.map((k) => k.rel));
    return { safety, target, deleted: deleted.filter((rel) => !kept.has(rel)), written };
  }
}
