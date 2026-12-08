import { spawn } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 체크포인트용 Git 실행(PRD 15.4). 항상 동봉 MinGit 을 쓰고(시스템 Git 을 찾지 않는다),
 * 사용자 Git 설정·훅·속성이 끼어들지 않게 격리한다.
 */

/** Git 이 늘 아는 빈 트리. 속성 원본으로 주면 프로젝트의 .gitattributes 를 무시한다. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export class GitError extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly stderr: string,
  ) {
    super(message);
    this.name = "GitError";
  }
}

/**
 * 동봉 MinGit 의 git.exe 를 찾는다. 시스템 PATH 는 보지 않는다.
 * 1) CODEAGENT_MINGIT(폴더) 2) node.exe 옆 mingit/(반입 패키지) 3) 저장소의 vendor/mingit(개발)
 */
export function findBundledGit(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates: string[] = [];
  const override = env.CODEAGENT_MINGIT;
  if (override !== undefined && override !== "") candidates.push(path.join(override, "cmd", "git.exe"));
  candidates.push(path.join(path.dirname(process.execPath), "mingit", "cmd", "git.exe"));
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 6; i++) {
    candidates.push(path.join(dir, "vendor", "mingit", "cmd", "git.exe"));
    dir = path.dirname(dir);
  }
  return candidates.find((c) => existsSync(c));
}

export interface GitRunnerOptions {
  gitExe: string;
  gitDir: string;
  workTree: string;
  /** 빈 전역 설정·빈 훅 폴더를 둘 곳 */
  scratchDir: string;
}

export interface GitResult {
  stdout: Buffer;
  stderr: string;
}

/** 격리된 환경으로 git 을 부른다 */
export class GitRunner {
  private readonly env: Record<string, string>;
  private readonly configArgs: string[];

  constructor(readonly options: GitRunnerOptions) {
    mkdirSync(options.scratchDir, { recursive: true });
    const hooks = path.join(options.scratchDir, "no-hooks");
    mkdirSync(hooks, { recursive: true });
    const globalConfig = path.join(options.scratchDir, "empty.gitconfig");
    if (!existsSync(globalConfig)) writeFileSync(globalConfig, "");
    const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
    this.env = {
      SystemRoot: systemRoot,
      // 시스템 Git 이 끼지 않게 PATH 는 System32 만
      PATH: `${path.join(systemRoot, "System32")};${systemRoot}`,
      TEMP: process.env.TEMP ?? options.scratchDir,
      TMP: process.env.TMP ?? options.scratchDir,
      HOME: options.scratchDir,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_DIR: options.gitDir,
      GIT_WORK_TREE: options.workTree,
      GIT_ATTR_SOURCE: EMPTY_TREE,
      GIT_LITERAL_PATHSPECS: "1",
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "CodeAgent",
      GIT_AUTHOR_EMAIL: "codeagent@localhost",
      GIT_COMMITTER_NAME: "CodeAgent",
      GIT_COMMITTER_EMAIL: "codeagent@localhost",
      LC_ALL: "C",
    };
    this.configArgs = [
      ["core.hooksPath", hooks],
      ["core.autocrlf", "false"],
      ["core.safecrlf", "false"],
      ["core.fsmonitor", "false"],
      ["core.quotePath", "false"],
      ["core.longpaths", "true"],
      ["core.fscache", "true"],
      ["core.preloadIndex", "true"],
      ["core.filemode", "false"],
      ["core.ignoreCase", process.platform === "win32" ? "true" : "false"],
      ["gc.auto", "0"],
      ["maintenance.auto", "false"],
      ["commit.gpgSign", "false"],
    ].flatMap(([k, v]) => ["-c", `${k ?? ""}=${v ?? ""}`]);
  }

  async run(
    args: string[],
    options: { input?: Buffer | string; allowExit?: number[]; omitEnv?: string[] } = {},
  ): Promise<GitResult> {
    const env = { ...this.env };
    for (const key of options.omitEnv ?? []) delete env[key];
    return new Promise((resolve, reject) => {
      const child = spawn(this.options.gitExe, [...this.configArgs, ...args], {
        cwd: this.options.workTree,
        env,
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (b: Buffer) => out.push(b));
      child.stderr.on("data", (b: Buffer) => err.push(b));
      child.on("error", (e) => reject(new GitError(`git 을 실행하지 못했습니다: ${e.message}`, null, "")));
      child.on("close", (code) => {
        const stderr = Buffer.concat(err).toString("utf8");
        if (code === 0 || (code !== null && options.allowExit?.includes(code) === true)) {
          resolve({ stdout: Buffer.concat(out), stderr });
        } else {
          reject(new GitError(`git ${args[0] ?? ""} 실패(종료 ${String(code)}): ${stderr.trim().slice(0, 500)}`, code, stderr));
        }
      });
      child.stdin.end(options.input ?? "");
    });
  }

  async text(args: string[]): Promise<string> {
    return (await this.run(args)).stdout.toString("utf8");
  }
}
