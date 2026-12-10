import type { Grade } from "../policy/grades.js";

/**
 * 셸 명령 판정 표(PRD 7.4·15.3). 분기 코드가 아니라 이 데이터로 판정한다.
 * 이름은 모두 소문자, 실행 파일 확장자(.exe·.cmd·.bat·.com)는 뺀 이름이다.
 * 표에 없는 명령은 exec(승인)다.
 */

/** PowerShell 조회 cmdlet. 위치 인자와 pathParams 값은 프로젝트 안 경로여야 한다. */
export interface ReadCmdlet {
  aliases: readonly string[];
  /** 경로를 받는 매개변수 */
  pathParams: readonly string[];
  /** 값을 받지 않는 스위치 */
  switches: readonly string[];
  /** 값을 받는 매개변수(값은 경로가 아니다) */
  valueParams: readonly string[];
  /** 위치 인자 중 앞의 몇 개가 경로가 아닌 값인가(Select-String 의 패턴) */
  leadingValues?: number;
  /** 위치 인자를 경로로 보지 않는다(Write-Output) */
  positionalAreValues?: boolean;
}

export const READ_CMDLETS: Readonly<Record<string, ReadCmdlet>> = {
  "get-childitem": {
    aliases: ["ls", "dir", "gci"],
    pathParams: ["path", "literalpath"],
    switches: ["recurse", "force", "name", "file", "directory", "hidden", "readonly", "system"],
    valueParams: ["filter", "include", "exclude", "depth", "attributes"],
  },
  "get-content": {
    aliases: ["cat", "type", "gc"],
    pathParams: ["path", "literalpath"],
    switches: ["raw"],
    valueParams: ["totalcount", "tail", "head", "first", "last", "encoding", "readcount", "delimiter"],
  },
  "select-string": {
    aliases: ["sls"],
    pathParams: ["path", "literalpath"],
    switches: ["simplematch", "casesensitive", "notmatch", "list", "allmatches", "quiet", "raw"],
    valueParams: ["pattern", "context", "encoding", "include", "exclude"],
    leadingValues: 1,
  },
  "get-item": { aliases: ["gi"], pathParams: ["path", "literalpath"], switches: ["force"], valueParams: [] },
  "test-path": { aliases: [], pathParams: ["path", "literalpath"], switches: ["isvalid"], valueParams: ["pathtype"] },
  "get-location": { aliases: ["pwd", "gl"], pathParams: [], switches: [], valueParams: [] },
  "write-output": { aliases: ["echo", "write"], pathParams: [], switches: ["noenumerate"], valueParams: [], positionalAreValues: true },
  "get-date": { aliases: [], pathParams: [], switches: [], valueParams: ["format", "uformat"], positionalAreValues: true },
};

/** 형상 관리 하위 명령의 판정. read 는 옵션 허용 목록 안에서만 read 다. */
export interface VcsSubcommand {
  grade: Grade;
  /** read 일 때 허용하는 옵션. "--format=" 처럼 = 로 끝나면 그 접두어의 값 전부 */
  options?: readonly string[];
  /** 다음 인자를 값으로 받는 옵션 */
  valueOptions?: readonly string[];
  reason?: string;
  /**
   * 위치 인자를 받지 않는 조회(git branch·git remote). 이 명령들의 위치 인자는 만들기·바꾸기·원격 접속이라
   * (git branch 새이름, git remote update·remove·set-url) 경로 검사로 read 를 줄 수 없다. 위치 인자가 있으면
   * 첫 위치 인자로 first 에서 등급을 찾고, 없으면 grade 다.
   */
  positional?: { grade: Grade; reason: string; first?: Readonly<Record<string, Grade>> };
}

export interface VcsCommand {
  subcommands: Readonly<Record<string, VcsSubcommand>>;
  /** 표에 없는 하위 명령의 등급 */
  fallback: Grade;
}

const CONTENT_REASON = "파일 내용을 보여 주는 형상 관리 명령은 형상 관리 도구로 실행합니다(.agentignore 적용)";

const GIT_LOG_OPTIONS = [
  "--oneline", "--graph", "--decorate", "--stat", "--shortstat", "--name-only", "--name-status", "--no-merges",
  "--merges", "--first-parent", "--reverse", "--all", "--date=", "--format=", "--pretty=", "--max-count=",
  "--since=", "--until=", "--after=", "--before=", "--author=", "--grep=", "--abbrev-commit", "--no-decorate",
  "-n", "--follow", "--",
] as const;

export const VCS_COMMANDS: Readonly<Record<string, VcsCommand>> = {
  git: {
    fallback: "exec",
    subcommands: {
      status: {
        grade: "read",
        options: ["-s", "--short", "-b", "--branch", "--porcelain", "--porcelain=", "-u", "--untracked-files=", "--ignored", "--long", "-v", "--"],
      },
      log: { grade: "read", options: GIT_LOG_OPTIONS, valueOptions: ["-n", "--author", "--since", "--until", "--grep", "--max-count"] },
      branch: {
        grade: "read",
        options: ["-a", "--all", "-r", "--remotes", "-v", "-vv", "--list", "--show-current", "--no-color"],
        positional: { grade: "exec", reason: "브랜치 만들기·바꾸기" },
      },
      "rev-parse": { grade: "read", options: ["--show-toplevel", "--abbrev-ref", "--short", "--git-dir", "--is-inside-work-tree", "--verify"] },
      "ls-files": { grade: "read", options: ["-m", "--modified", "-o", "--others", "--exclude-standard", "-d", "--deleted", "-c", "--cached", "--"] },
      remote: {
        grade: "read",
        options: ["-v", "--verbose"],
        // update·prune·show 는 원격 서버에 접속하고, 나머지(add·remove·rename·set-url…)는 .git/config 를 바꾼다
        positional: {
          grade: "exec",
          reason: "원격 저장소 설정 변경",
          first: { update: "network", prune: "network", show: "network", "set-head": "network" },
        },
      },
      diff: { grade: "exec", reason: CONTENT_REASON },
      show: { grade: "exec", reason: CONTENT_REASON },
      blame: { grade: "exec", reason: CONTENT_REASON },
      push: { grade: "network", reason: "원격 반영" },
      fetch: { grade: "network" },
      pull: { grade: "network" },
      clone: { grade: "network" },
      "ls-remote": { grade: "network" },
      submodule: { grade: "network" },
      reset: { grade: "destructive", reason: "작업 사본 되돌리기" },
      checkout: { grade: "destructive", reason: "작업 사본 덮어쓰기" },
      restore: { grade: "destructive", reason: "작업 사본 되돌리기" },
      switch: { grade: "destructive", reason: "작업 사본 덮어쓰기" },
      clean: { grade: "destructive", reason: "추적하지 않는 파일 삭제" },
      stash: { grade: "destructive", reason: "작업 사본 변경" },
      rebase: { grade: "destructive" },
      merge: { grade: "destructive" },
      "cherry-pick": { grade: "destructive" },
      revert: { grade: "destructive" },
      rm: { grade: "destructive", reason: "삭제" },
      mv: { grade: "destructive", reason: "이동" },
      apply: { grade: "destructive" },
      am: { grade: "destructive" },
    },
  },
  svn: {
    fallback: "exec",
    subcommands: {
      status: { grade: "read", options: ["-v", "--verbose", "-q", "--quiet", "--xml", "--no-ignore", "--depth", "-u", "--show-updates"], valueOptions: ["--depth"] },
      info: { grade: "read", options: ["--xml", "--show-item", "-R", "--depth"], valueOptions: ["--show-item", "--depth"] },
      log: {
        grade: "read",
        options: ["-l", "--limit", "-v", "--verbose", "-q", "--quiet", "--xml", "-r", "--revision", "--stop-on-copy", "--search"],
        valueOptions: ["-l", "--limit", "-r", "--revision", "--search"],
      },
      diff: { grade: "exec", reason: CONTENT_REASON },
      cat: { grade: "exec", reason: CONTENT_REASON },
      blame: { grade: "exec", reason: CONTENT_REASON },
      commit: { grade: "network", reason: "원격 반영(SVN 커밋은 곧바로 서버에 반영된다)" },
      import: { grade: "network", reason: "원격 반영" },
      checkout: { grade: "network" },
      export: { grade: "network" },
      update: { grade: "destructive", reason: "서버 내용으로 작업 사본을 바꾼다" },
      switch: { grade: "destructive", reason: "작업 사본 덮어쓰기" },
      revert: { grade: "destructive", reason: "작업 사본 되돌리기" },
      delete: { grade: "destructive", reason: "삭제" },
      move: { grade: "destructive", reason: "이동" },
      copy: { grade: "destructive" },
      merge: { grade: "destructive" },
      cleanup: { grade: "destructive" },
      resolve: { grade: "destructive" },
      resolved: { grade: "destructive" },
      relocate: { grade: "destructive" },
      patch: { grade: "destructive" },
      mkdir: { grade: "exec" },
    },
  },
};

/** SVN 하위 명령 별칭 */
export const SVN_ALIASES: Readonly<Record<string, string>> = {
  st: "status", stat: "status", ci: "commit", co: "checkout", up: "update", sw: "switch", del: "delete",
  remove: "delete", rm: "delete", mv: "move", rename: "move", ren: "move", cp: "copy", praise: "blame",
  annotate: "blame", ann: "blame", di: "diff",
};

/** 명령 이름만으로 정하는 등급. 형상 관리·조회 cmdlet 은 위 표가 먼저다. */
export const NAMED_GRADES: Readonly<Record<string, { grade: Grade; reason: string }>> = Object.fromEntries([
  ...[
    "remove-item", "rm", "del", "erase", "rd", "rmdir", "ri", "move-item", "mv", "move", "mi", "rename-item", "ren",
    "rni", "clear-content", "clc", "clear-item", "cli", "format-volume", "format", "stop-process", "kill", "spps",
    "taskkill", "stop-service", "restart-computer", "stop-computer", "shutdown", "set-executionpolicy", "reg",
    "takeown", "icacls", "cacls", "cipher", "diskpart", "robocopy", "rimraf", "remove-itemproperty", "set-acl",
  ].map((n) => [n, { grade: "destructive" as const, reason: "삭제·이동·시스템 변경" }]),
  ...[
    "invoke-expression", "iex", "start-process", "start", "saps", "cmd", "powershell", "pwsh", "wsl", "bash", "sh",
    "wscript", "cscript", "mshta", "rundll32", "regsvr32", "invoke-command", "icm", "start-job", "sajb", "runas",
  ].map((n) => [n, { grade: "destructive" as const, reason: "다른 셸·프로세스를 거쳐 실행하므로 판정할 수 없습니다" }]),
  ...[
    "curl", "wget", "invoke-webrequest", "iwr", "invoke-restmethod", "irm", "start-bitstransfer", "ssh", "scp",
    "sftp", "ftp", "telnet", "nc", "ncat", "send-mailmessage", "enter-pssession", "new-pssession", "npx", "bitsadmin",
    "certutil",
  ].map((n) => [n, { grade: "network" as const, reason: "외부 네트워크 전송" }]),
]);

/** 패키지 관리자: 하위 명령이 설치·게시면 network */
export const PACKAGE_MANAGERS: Readonly<Record<string, readonly string[]>> = {
  npm: ["install", "i", "ci", "add", "update", "up", "upgrade", "publish", "exec", "x", "link", "dlx"],
  yarn: ["install", "add", "upgrade", "up", "publish", "dlx"],
  pnpm: ["install", "i", "add", "update", "up", "publish", "dlx", "exec"],
  pip: ["install", "download", "wheel"],
  pip3: ["install", "download", "wheel"],
  composer: ["install", "update", "require", "create-project"],
  uv: ["add", "sync", "pip", "tool", "run"],
};
