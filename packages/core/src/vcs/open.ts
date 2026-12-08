import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { findBundledGit } from "../checkpoint/git.js";
import type { Settings } from "../config/schema.js";
import type { ProjectFs } from "../fs/project-fs.js";
import { childEnv } from "../shell/runner.js";
import { findOnPath, parseJsonc } from "./exec.js";
import { GitAdapter } from "./git.js";
import { SvnAdapter } from "./svn.js";
import type { VcsAdapter, VcsKind } from "./types.js";

/** 프로젝트에서 위로 올라가며 가장 가까운 .git 또는 .svn 을 찾는다 */
export function detectVcs(projectRoot: string): { kind: VcsKind; root: string } | undefined {
  let dir = path.resolve(projectRoot);
  for (;;) {
    if (existsSync(path.join(dir, ".git"))) return { kind: "git", root: dir };
    const svn = path.join(dir, ".svn");
    if (existsSync(svn) && statSync(svn).isDirectory()) return { kind: "svn", root: dir };
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** VS Code 사용자 설정에서 svn-scm 의 svn.path 를 읽는다 */
export function vscodeSvnPath(env: NodeJS.ProcessEnv): string | undefined {
  const appData = env.APPDATA;
  if (appData === undefined || appData === "") return undefined;
  const file = path.join(appData, "Code", "User", "settings.json");
  if (!existsSync(file)) return undefined;
  try {
    const settings = parseJsonc(readFileSync(file, "utf8")) as Record<string, unknown>;
    const value = settings["svn.path"];
    return typeof value === "string" && value.trim() !== "" ? path.normalize(value) : undefined;
  } catch {
    return undefined;
  }
}

/** svn 실행 파일: 설정 → svn-scm 의 svn.path → PATH (svn-scm 과 같은 실행 파일을 쓴다) */
export function findSvn(settings: Settings, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidates = [settings.vcs.svnPath, vscodeSvnPath(env)].filter((c): c is string => c !== undefined);
  return candidates.find((c) => existsSync(c)) ?? findOnPath("svn", env, existsSync);
}

/** 사용자 저장소용 git: 설치된 Git 우선, 없으면 동봉 MinGit(1단계 계획 7절) */
export function findGit(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return findOnPath("git", env, existsSync) ?? findBundledGit(env);
}

export interface OpenVcsResult {
  adapter?: VcsAdapter;
  /** 형상 관리 도구를 끈 이유(사용자 안내) */
  message?: string;
}

export function openVcs(fs: ProjectFs, settings: Settings, env: NodeJS.ProcessEnv = process.env): OpenVcsResult {
  const found = detectVcs(fs.root);
  if (found === undefined) return {};
  const childEnvVars = childEnv(env, settings.shell.envAllow);
  if (found.kind === "git") {
    const exe = findGit(env);
    if (exe === undefined) return { message: "Git 실행 파일을 찾지 못해 형상 관리 도구를 끕니다." };
    return { adapter: new GitAdapter(found.root, fs, exe, childEnvVars) };
  }
  const exe = findSvn(settings, env);
  if (exe === undefined) {
    return {
      message:
        "SVN 작업 사본이지만 svn 명령줄 도구를 찾지 못해 형상 관리 도구를 끕니다. TortoiseSVN 설치 때 'command line client tools' 를 선택하거나 VS Code 설정 svn.path 를 지정하세요.",
    };
  }
  return {
    adapter: new SvnAdapter(found.root, fs, exe, childEnvVars, {
      lockRetries: settings.vcs.lockRetries,
      lockRetryDelayMs: settings.vcs.lockRetryDelayMs,
    }),
  };
}
