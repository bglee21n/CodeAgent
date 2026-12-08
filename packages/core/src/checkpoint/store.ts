import { existsSync, statSync } from "node:fs";
import path from "node:path";
import type { ProjectFs } from "../fs/project-fs.js";
import type { Grade } from "../policy/grades.js";
import { GitRunner } from "./git.js";

/**
 * 체크포인트(PRD 15.4·1단계 계획 M5): 프로젝트 밖 그림자 Git 저장소에 도구가 파일을 바꾸기 전 상태를 커밋한다.
 *
 * - 대상은 에이전트가 보는 파일 그대로다(ProjectFs.walk: .agentignore·검색 제외·.git/.svn 등 금지 이름 제외)
 *   에 크기 상한을 더한 것. 프로젝트의 .gitignore 부정 규칙(!)으로 막힌 파일이 들어오는 일이 없게
 *   Git 의 무시 규칙이 아니라 이 목록을 직접 넘긴다.
 * - 커밋은 refs/heads/main 하나에 일렬로 쌓는다. 바뀐 것이 없으면 새 커밋을 만들지 않는다.
 * - 복원은 먼저 현재 상태를 "복원 전" 체크포인트로 남긴 뒤(복원도 되돌릴 수 있게) 대상의 파일을 쓰고,
 *   대상 뒤에 생긴 파일을 지운다.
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

/** 셸 명령·파일 수정처럼 파일을 바꿀 수 있는 등급은 실행 전에 체크포인트를 만든다 */
export function needsCheckpoint(grade: Grade): boolean {
  return grade !== "read";
}

export class CheckpointStore {
  private constructor(
    private readonly git: GitRunner,
    private readonly options: CheckpointStoreOptions,
  ) {}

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

  /** 스냅숏 대상 파일(상대 경로)과 크기 상한으로 빠진 파일 */
  private collect(): { files: string[]; skippedLarge: string[] } {
    const files: string[] = [];
    const skippedLarge: string[] = [];
    for (const entry of this.options.fs.walk()) {
      let size: number;
      try {
        size = statSync(entry.abs).size;
      } catch {
        continue;
      }
      if (size > this.options.maxFileBytes) skippedLarge.push(entry.rel);
      else files.push(entry.rel);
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

  async snapshot(label: string): Promise<SnapshotResult> {
    const started = Date.now();
    const { files, skippedLarge } = this.collect();
    const tree = await this.writeTree(files);
    const parent = await this.head();
    if (parent !== undefined) {
      const parentTree = (await this.git.text(["rev-parse", `${parent}^{tree}`])).trim();
      if (parentTree === tree) {
        const checkpoint = await this.get(parent);
        return { checkpoint, created: false, skippedLarge, durationMs: Date.now() - started };
      }
    }
    const args = ["commit-tree", tree, "-F", "-", ...(parent === undefined ? [] : ["-p", parent])];
    const id = (await this.git.run(args, { input: label })).stdout.toString("utf8").trim();
    await this.git.run(["update-ref", REF, id]);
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
    const target = to ?? (await this.writeTree(this.collect().files));
    const args = ["diff-tree", "-r", "--no-color", "--no-ext-diff", "--no-textconv", "-M", options.stat === true ? "--stat" : "-p"];
    return this.git.text([...args, from, target]);
  }

  /** 체크포인트에 있던 파일 내용(없거나 대용량으로 빠졌으면 undefined). rel 은 '/' 구분 상대 경로 */
  async file(id: string, rel: string): Promise<Buffer | undefined> {
    const result = await this.git.run(["cat-file", "blob", `${id}:${rel}`], { allowExit: [128] });
    return result.stdout.length === 0 && result.stderr !== "" ? undefined : result.stdout;
  }

  async restore(id: string): Promise<RestoreResult> {
    const target = await this.get(id);
    const safety = (await this.snapshot(`복원 전(${target.label.split("\n")[0] ?? ""})`)).checkpoint;
    const changes = await this.git.run(["diff-tree", "-r", "-z", "--no-renames", "--name-status", safety.id, target.id]);
    const fields = changes.stdout.toString("utf8").split("\0").filter((p) => p !== "");
    const deleted: string[] = [];
    let written = 0;
    for (let i = 0; i + 1 < fields.length; i += 2) {
      if (fields[i] === "D") deleted.push(fields[i + 1] ?? "");
      else written++;
    }
    // 색인 = 복원 전 스냅숏이므로, 대상 트리로 바꾸면 Git 이 바뀐 파일만 쓰고 뒤에 생긴 파일(과 빈 폴더)을 지운다.
    await this.git.run(["read-tree", "--reset", "-u", target.id]);
    return { safety, target, deleted, written };
  }
}
