/**
 * 프로젝트 폴더 안으로 파일 접근을 가두는 유일한 자리(PRD 7.2, 1단계 구현 계획 M2).
 * 파일 도구는 모두 여기를 거친다. 다른 모듈이 node:fs 로 프로젝트 파일을 직접 쓰지 않는다.
 *
 * - 경로는 존재하는 가장 가까운 조상을 실제 경로(심볼릭 링크·정션·8.3 짧은 이름 해석)로 바꾼 뒤 판정한다.
 * - Windows 에서 다른 파일을 가리킬 수 있는 표기(대체 데이터 스트림, UNC·장치 경로, 예약 장치 이름,
 *   끝 점·공백)는 해석 전에 거부한다.
 * - 쓰기 금지 이름(.git, .svn, .agentignore)은 경로 어디에 있어도 쓰지 못한다(대소문자 무시).
 *   쓰기 금지 경로(files.forbiddenPaths, 기본 /.vscode/settings.json — 에이전트 설정 파일)도 쓰지 못한다.
 * - .agentignore(+ 설정의 기본 목록)에 걸리는 파일은 읽기·검색도 막는다.
 */
import { existsSync, readFileSync, readdirSync, realpathSync, type Dirent } from "node:fs";
import path from "node:path";
import ignore, { type Ignore } from "ignore";
import type { FilesSettings } from "../config/schema.js";

export type PathErrorCode = "invalid_path" | "outside_project" | "forbidden" | "ignored";

export class PathError extends Error {
  constructor(
    readonly code: PathErrorCode,
    message: string,
    readonly input: string,
  ) {
    super(message);
    this.name = "PathError";
  }
}

export interface ResolvedPath {
  /** 실제 절대 경로 */
  abs: string;
  /** 프로젝트 루트 기준 상대 경로(구분자 /) */
  rel: string;
}

const RESERVED_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)$/i;

export interface ProjectFsOptions {
  files: FilesSettings;
  /** 플랫폼(테스트용). 기본은 현재 플랫폼 */
  platform?: NodeJS.Platform;
}

export class ProjectFs {
  readonly root: string;
  private readonly win: boolean;
  private readonly p: path.PlatformPath;
  private readonly agentIgnore: Ignore;
  private readonly searchIgnore: Ignore;
  private readonly forbidden: ReadonlySet<string>;
  private readonly forbiddenPaths: Ignore;

  constructor(
    root: string,
    readonly options: ProjectFsOptions,
  ) {
    const platform = options.platform ?? process.platform;
    this.win = platform === "win32";
    this.p = this.win ? path.win32 : path.posix;
    this.root = realpathSync.native(this.p.resolve(root));
    this.forbidden = new Set(options.files.forbiddenNames.map((n) => this.fold(n)));
    this.forbiddenPaths = ignore({ ignorecase: this.win }).add(options.files.forbiddenPaths);
    this.agentIgnore = ignore({ ignorecase: this.win }).add(options.files.ignore);
    const projectAgentIgnore = this.p.join(this.root, ".agentignore");
    if (existsSync(projectAgentIgnore)) this.agentIgnore.add(readFileSync(projectAgentIgnore, "utf8"));
    this.searchIgnore = ignore({ ignorecase: this.win }).add(options.files.searchExclude);
    const gitignore = this.p.join(this.root, ".gitignore");
    if (existsSync(gitignore)) this.searchIgnore.add(readFileSync(gitignore, "utf8"));
  }

  private fold(name: string): string {
    return this.win ? name.toLowerCase() : name;
  }

  /** 표기 검사: 해석 전에 Windows 별칭 표기를 막는다. */
  private checkSyntax(input: string): void {
    const fail = (why: string): never => {
      throw new PathError("invalid_path", `쓸 수 없는 경로 표기(${why}): ${input}`, input);
    };
    if (input.trim() === "") fail("빈 경로");
    if (input.includes("\0")) fail("NUL 문자");
    if (!this.win) return;
    if (/^[\\/]{2}/.test(input)) fail("UNC·장치 경로");
    const withoutDrive = /^[a-zA-Z]:/.test(input) ? input.slice(2) : input;
    if (withoutDrive.includes(":")) fail("대체 데이터 스트림 또는 드라이브 표기");
    for (const segment of input.split(/[\\/]+/)) {
      if (segment === "" || segment === "." || segment === "..") continue;
      if (/[. ]$/.test(segment)) fail("끝이 점·공백인 이름");
      if (/[<>"|?*]/.test(segment)) fail("쓸 수 없는 문자");
      const stem = segment.split(".")[0] ?? "";
      if (RESERVED_DEVICE.test(stem.trim())) fail("예약된 장치 이름");
    }
  }

  /** 존재하는 가장 가까운 조상을 실제 경로로 바꾸고 나머지를 붙인다. */
  private realize(abs: string): string {
    const rest: string[] = [];
    let current = abs;
    for (;;) {
      try {
        const real = realpathSync.native(current);
        return rest.length === 0 ? real : this.p.join(real, ...rest.reverse());
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        const parent = this.p.dirname(current);
        if (parent === current) return abs;
        rest.push(this.p.basename(current));
        current = parent;
      }
    }
  }

  private relativeInside(abs: string): string | undefined {
    const rel = this.p.relative(this.root, abs);
    if (rel === "") return "";
    if (rel.startsWith("..") || this.p.isAbsolute(rel)) return undefined;
    return rel.split(this.p.sep).join("/");
  }

  /**
   * 읽기·쓰기 공통 해석. intent 에 따라 금지 이름·무시 목록을 적용한다.
   * baseRel 이 있으면 상대 경로를 그 폴더(프로젝트 안 상대 경로, 이미 해석된 값) 기준으로 푼다.
   */
  resolve(input: string, intent: "read" | "write", baseRel = ""): ResolvedPath {
    this.checkSyntax(input);
    const base = baseRel === "" ? this.root : this.p.join(this.root, ...baseRel.split("/"));
    const abs = this.realize(this.p.resolve(base, input));
    const rel = this.relativeInside(abs);
    if (rel === undefined) {
      throw new PathError("outside_project", `프로젝트 폴더 밖입니다: ${input}`, input);
    }
    const segments = rel === "" ? [] : rel.split("/");
    if (intent === "write") {
      if (rel === "") throw new PathError("forbidden", "프로젝트 루트 자체에는 쓸 수 없습니다", input);
      const hit = segments.find((s) => this.forbidden.has(this.fold(s)));
      if (hit !== undefined) throw new PathError("forbidden", `에이전트가 쓸 수 없는 경로입니다(${hit}): ${input}`, input);
      if (this.forbiddenPaths.ignores(rel)) throw new PathError("forbidden", `에이전트가 쓸 수 없는 경로입니다(에이전트 설정 파일): ${input}`, input);
    }
    if (rel !== "" && this.isAgentIgnored(rel)) {
      throw new PathError("ignored", `.agentignore 로 막힌 파일입니다: ${input}`, input);
    }
    return { abs, rel };
  }

  isAgentIgnored(rel: string): boolean {
    return this.agentIgnore.ignores(rel);
  }

  /** 검색에서 뺄 경로인지(.agentignore, 검색 제외 목록, .gitignore, 금지 이름 폴더) */
  /**
   * 검색 제외를 더한다(형상 관리의 svn:ignore·global-ignores 결과 등). 경로는 프로젝트 기준이고,
   * "/" 로 끝나면 폴더다. 글자 그대로 맞추도록 gitignore 특수 문자를 이스케이프한다.
   */
  addSearchExclude(paths: readonly string[]): void {
    const patterns = paths
      .filter((p) => p !== "" && p !== ".")
      .map((p) => `/${p.replace(/[\\*?[\]!#]/g, (c) => `\\${c}`)}`);
    if (patterns.length > 0) this.searchIgnore.add(patterns);
  }

  isSearchExcluded(rel: string, isDirectory: boolean): boolean {
    const name = rel.split("/").pop() ?? rel;
    if (isDirectory && this.forbidden.has(this.fold(name))) return true;
    const probe = isDirectory ? `${rel}/` : rel;
    return this.agentIgnore.ignores(probe) || this.searchIgnore.ignores(probe);
  }

  /** 검색 대상 파일(상대 경로)을 차례로 낸다. 심볼릭 링크·정션은 따라가지 않는다. */
  *walk(startRel = ""): Generator<ResolvedPath> {
    const stack: string[] = [startRel];
    while (stack.length > 0) {
      const dirRel = stack.pop() as string;
      const dirAbs = dirRel === "" ? this.root : this.p.join(this.root, ...dirRel.split("/"));
      let entries: Dirent[];
      try {
        entries = readdirSync(dirAbs, { withFileTypes: true });
      } catch {
        continue;
      }
      entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
      const subdirs: string[] = [];
      for (const entry of entries) {
        const rel = dirRel === "" ? entry.name : `${dirRel}/${entry.name}`;
        // 심볼릭 링크·정션(Windows 에서 lstat 이 링크로 본다)은 따라가지 않는다
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) {
          if (!this.isSearchExcluded(rel, true)) subdirs.push(rel);
        } else if (entry.isFile() && !this.isSearchExcluded(rel, false)) {
          yield { abs: this.p.join(dirAbs, entry.name), rel };
        }
      }
      stack.push(...subdirs.reverse());
    }
  }
}
