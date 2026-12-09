import type { Grade } from "../policy/grades.js";

export type VcsKind = "git" | "svn";

export type ChangeKind = "modified" | "added" | "deleted" | "untracked" | "renamed" | "conflicted" | "missing" | "other";

export interface StatusEntry {
  /** 프로젝트 루트 기준 상대 경로(/) */
  path: string;
  kind: ChangeKind;
}

export interface LogEntry {
  revision: string;
  author: string;
  date: string;
  message: string;
}

export interface VcsInfo {
  kind: VcsKind;
  /** 작업 사본 루트(절대 경로) */
  root: string;
  /** Git 브랜치 또는 SVN URL */
  branch: string;
  /** Git 커밋 또는 SVN 리비전 */
  revision: string;
}

export interface CommitResult {
  revision: string;
  /** 커밋 전에 새로 추가한 파일 */
  added: string[];
}

/** 공통 연산(PRD 15.9). 정책은 명령 문자열이 아니라 이 연산에 매긴다. */
export interface VcsAdapter {
  readonly kind: VcsKind;
  /** 작업 사본 루트 */
  readonly root: string;
  status(): Promise<StatusEntry[]>;
  /** 프로젝트 안의 바뀐 파일(또는 주어진 파일)의 diff. .agentignore 대상은 뺀다 */
  diff(paths?: string[]): Promise<string>;
  log(limit: number): Promise<LogEntry[]>;
  info(): Promise<VcsInfo>;
  revert(paths: string[]): Promise<string[]>;
  commit(message: string, paths: string[]): Promise<CommitResult>;
  /** svn:ignore·global-ignores·.gitignore 로 무시되는 경로(검색 제외에 더한다) */
  ignored(): Promise<string[]>;
}

export type VcsOperation = "status" | "diff" | "log" | "info" | "revert" | "commit";

/** 연산의 등급. SVN 커밋은 곧바로 서버에 반영되므로 원격 반영(network)이다. */
/** svnServerQueries: SVN 서버를 부르는 조회(log)를 자동으로 둘지(PRD 15.9, 설정 vcs.svnServerQueries) */
export function operationGrade(kind: VcsKind, op: VcsOperation, svnServerQueries = true): Grade {
  switch (op) {
    case "log":
      return kind === "svn" && !svnServerQueries ? "network" : "read";
    case "status":
    case "diff":
    case "info":
      return "read";
    case "revert":
      return "destructive";
    case "commit":
      return kind === "svn" ? "network" : "exec";
  }
}

export class VcsError extends Error {
  constructor(
    message: string,
    readonly stderr = "",
  ) {
    super(message);
    this.name = "VcsError";
  }
}
