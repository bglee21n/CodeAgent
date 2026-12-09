/**
 * 서브 프로젝트 탐지(2단계 M11). 프로젝트를 걸으며 언어 프로필의 detect 마커가 있는 폴더를 서브 프로젝트로 잡는다.
 * 루트도 마커가 있으면 서브 프로젝트 하나다. 중첩되면 파일은 가장 가까운 서브 프로젝트에 속한다.
 *
 * 검증 명령의 조건(ifFiles·ifPackageScript)은 서브 프로젝트 폴더 기준으로 판정한다. 검증 명령은 그 폴더에서 돈다
 * (run_command 의 cwd) — 다른 폴더에서 같은 명령을 부르면 그 폴더의 설정이 무엇이든 돌게 되므로 verify 로 보지 않는다.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { Settings } from "../config/schema.js";
import type { ProjectFs } from "../fs/project-fs.js";

export interface LanguageDetection {
  names: string[];
  verifyCommands: string[];
  verifyCheckers: string[];
}

export interface Subproject {
  /** 프로젝트 루트 기준 상대 경로(구분자 /). 루트는 "" */
  path: string;
  languages: string[];
  /** 이 폴더에서 도는 검증 명령 */
  verifyCommands: string[];
  /** 내장 검사기(4단계 M28, 있을 때만) */
  verifyCheckers?: string[];
  /** 이 폴더에 AGENTS.md 가 있는지 */
  agentsMd: boolean;
}

/** 이보다 깊은 폴더의 마커는 보지 않는다(루트 = 0) */
export const SUBPROJECT_MAX_DEPTH = 6;

/**
 * 다른 서브 프로젝트 안에서는 서브 프로젝트로 잡지 않는 프로필. index.html 은 React 의 public/·문서 폴더처럼
 * 다른 프로젝트 안에 흔히 있고, 검증 명령도 규칙도 더하지 않는다.
 */
const NESTED_IGNORED_LANGUAGES: ReadonlySet<string> = new Set(["html"]);

const nocase = (): boolean => process.platform === "win32";

function matcherOf(globs: readonly string[]): (name: string) => boolean {
  const matchers = globs.map((p) => picomatch(p, { nocase: nocase(), dot: true }));
  return (name) => matchers.some((m) => m(name));
}

/** 설정의 언어 프로필 마커(detect)에 맞는 파일 이름인지 */
export function markerMatcher(settings: Settings): (fileName: string) => boolean {
  return matcherOf(Object.values(settings.languages).flatMap((l) => l.detect));
}

/** 폴더(절대 경로) 하나의 파일로 언어 프로필을 고른다 */
export function detectLanguages(dir: string, settings: Settings): LanguageDetection {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    entries = [];
  }
  const names: string[] = [];
  const verify: string[] = [];
  const checkers: string[] = [];
  const hasFile = (globs: readonly string[]): boolean => {
    const match = matcherOf(globs);
    return entries.some((e) => match(e));
  };
  for (const [name, profile] of Object.entries(settings.languages)) {
    if (!hasFile(profile.detect)) continue;
    if (profile.ifDependency !== undefined && !hasDependency(dir, profile.ifDependency)) continue;
    names.push(name);
    checkers.push(...(profile.verifyCheckers ?? []));
    for (const command of profile.verifyCommands) {
      if (typeof command === "string") {
        verify.push(command);
        continue;
      }
      if (command.ifFiles !== undefined && !hasFile(command.ifFiles)) continue;
      if (command.ifPackageScript !== undefined && !hasPackageScript(dir, command.ifPackageScript)) continue;
      verify.push(command.run);
    }
  }
  return { names, verifyCommands: [...new Set(verify)], verifyCheckers: [...new Set(checkers)] };
}

/** npm init 이 넣는 자리표시 test 스크립트 */
const NPM_PLACEHOLDER_TEST = /no test specified/;

function readPackageJson(dir: string): Record<string, unknown> | undefined {
  try {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as unknown;
    return typeof pkg === "object" && pkg !== null && !Array.isArray(pkg) ? (pkg as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function hasPackageScript(dir: string, script: string): boolean {
  const scripts = readPackageJson(dir)?.["scripts"];
  if (typeof scripts !== "object" || scripts === null) return false;
  const value = (scripts as Record<string, unknown>)[script];
  return typeof value === "string" && value.trim() !== "" && !NPM_PLACEHOLDER_TEST.test(value);
}

function hasDependency(dir: string, name: string): boolean {
  const pkg = readPackageJson(dir);
  if (pkg === undefined) return false;
  return ["dependencies", "devDependencies", "peerDependencies"].some((key) => {
    const deps = pkg[key];
    return typeof deps === "object" && deps !== null && Object.hasOwn(deps, name);
  });
}

export interface DetectResult {
  subprojects: Subproject[];
  /** 걸은 파일 수 */
  files: number;
  durationMs: number;
}

/**
 * 프로젝트를 걸어 서브 프로젝트를 찾는다. 검색 제외·.agentignore 는 ProjectFs.walk 가 적용한다.
 * 결과는 경로 순서(루트가 먼저).
 */
export function detectSubprojects(fs: ProjectFs, settings: Settings): DetectResult {
  const started = performance.now();
  const isMarker = markerMatcher(settings);
  const candidates = new Set<string>();
  let files = 0;
  for (const file of fs.walk()) {
    files++;
    const slash = file.rel.lastIndexOf("/");
    const dir = slash < 0 ? "" : file.rel.slice(0, slash);
    const depth = dir === "" ? 0 : dir.split("/").length;
    if (depth > SUBPROJECT_MAX_DEPTH || candidates.has(dir)) continue;
    if (isMarker(file.rel.slice(slash + 1))) candidates.add(dir);
  }

  const sorted = [...candidates].sort((a, b) => (a === "" ? -1 : b === "" ? 1 : a < b ? -1 : a > b ? 1 : 0));
  const found: Subproject[] = [];
  for (const dir of sorted) {
    const abs = dir === "" ? fs.root : path.join(fs.root, ...dir.split("/"));
    const detection = detectLanguages(abs, settings);
    if (detection.names.length === 0) continue;
    const nested = ownerOf(found, dir) !== undefined;
    if (nested && detection.names.every((n) => NESTED_IGNORED_LANGUAGES.has(n))) continue;
    found.push({
      path: dir,
      languages: detection.names,
      verifyCommands: detection.verifyCommands,
      ...(detection.verifyCheckers.length === 0 ? {} : { verifyCheckers: detection.verifyCheckers }),
      agentsMd: existsSync(path.join(abs, "AGENTS.md")),
    });
  }
  return { subprojects: found, files, durationMs: performance.now() - started };
}

function contains(dir: string, rel: string): boolean {
  return dir === "" || rel === dir || rel.startsWith(`${dir}/`);
}

/** 파일·폴더(상대 경로)가 속한 가장 가까운 서브 프로젝트 */
export function ownerOf(subprojects: readonly Subproject[], rel: string): Subproject | undefined {
  let best: Subproject | undefined;
  for (const sp of subprojects) {
    if (contains(sp.path, rel) && (best === undefined || sp.path.length > best.path.length)) best = sp;
  }
  return best;
}

/** 정확히 그 폴더가 루트인 서브 프로젝트 */
export function subprojectAt(subprojects: readonly Subproject[], rel: string): Subproject | undefined {
  return subprojects.find((sp) => sp.path === rel);
}

/** 바뀐 파일들이 속한 서브 프로젝트(중복 없이, 경로 순서) */
export function ownersOf(subprojects: readonly Subproject[], rels: Iterable<string>): Subproject[] {
  const owners = new Set<Subproject>();
  for (const rel of rels) {
    const owner = ownerOf(subprojects, rel);
    if (owner !== undefined) owners.add(owner);
  }
  return subprojects.filter((sp) => owners.has(sp));
}

/** 표시용 경로("" → ".") */
export function displayPath(rel: string): string {
  return rel === "" ? "." : rel;
}

/** 검증 표시(명령 + 내장 검사기, 4단계 M28). 둘 다 없으면 "(없음)" */
export function verifyLabel(sp: Subproject): string {
  const parts = [...sp.verifyCommands, ...(sp.verifyCheckers ?? []).map((c) => `${c}(내장 검사)`)];
  return parts.length === 0 ? "(없음)" : parts.join(" / ");
}
