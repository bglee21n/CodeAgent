import { PathError, type ProjectFs } from "../fs/project-fs.js";
import type { Classification, Grade } from "../policy/grades.js";
import {
  NAMED_GRADES,
  PACKAGE_MANAGERS,
  READ_CMDLETS,
  SVN_ALIASES,
  VCS_COMMANDS,
  type ReadCmdlet,
} from "./commands.js";
import type { CommandElement, ParsedCommand, PipelineElement } from "./ps-parser.js";

/** 등급의 무게. 복합 명령은 가장 무거운 등급을 따른다. */
const SEVERITY: Readonly<Record<Grade, number>> = {
  read: 0,
  verify: 1,
  write: 2,
  write_protected: 3,
  exec: 4,
  network: 5,
  destructive: 6,
};

export function heavier(a: Grade, b: Grade): Grade {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}

export interface ClassifyOptions {
  fs: ProjectFs;
  /** 프로젝트에 해당하는 언어 프로필의 검증 명령("npm test" 처럼 공백으로 나뉜 토큰) */
  verifyCommands: readonly string[];
  /** 명령의 작업 폴더(프로젝트 루트 기준 상대 경로). 인자의 상대 경로는 이 폴더 기준으로 푼다. 기본은 루트 */
  cwd?: string;
  /** 허용 명령 목록(설정 policy.allowedCommands, PRD 7.6): 앞부분이 맞고 나머지가 프로젝트 안 경로면 read */
  allowedCommands?: readonly string[];
  /** false 면 SVN 서버를 부르는 조회(svn log, svn status -u)를 network 등급으로(PRD 15.9). 기본 true */
  svnServerQueries?: boolean;
}

interface Part {
  grade: Grade;
  reason: string;
  paths: string[];
}

const undecidable = (reason: string): Part => ({ grade: "destructive", reason: `판정할 수 없는 명령: ${reason}`, paths: [] });
const execPart = (reason: string): Part => ({ grade: "exec", reason, paths: [] });

/** 파싱 결과로 셸 명령의 등급을 정한다(PRD 7.4·15.3). 판정할 수 없으면 destructive. */
export function classifyParsed(parsed: ParsedCommand, options: ClassifyOptions): Classification {
  const source = parsed.source;
  if (source.trim() === "") return toClassification(undecidable("빈 명령"));
  if (parsed.errors.length > 0) return toClassification(undecidable(`구문 오류 — ${parsed.errors[0] ?? ""}`));
  if (parsed.hasBlocks) return toClassification(undecidable("param·begin·process 블록"));
  if (source.includes("--%")) return toClassification(undecidable("--% 구문 분석 중지 기호"));
  if (parsed.statements.length === 0) return toClassification(undecidable("실행할 명령이 없습니다"));

  const compound: string[] = [];
  if (parsed.statements.length > 1) compound.push("여러 문");
  if (source.includes("`")) compound.push("백틱");
  const parts: Part[] = [];
  for (const statement of parsed.statements) {
    if (statement.kind !== "pipeline") {
      parts.push(undecidable(`${statement.type} 문`));
      continue;
    }
    if (statement.background) compound.push("백그라운드 실행");
    if (statement.elements.length > 1) compound.push("파이프라인");
    for (const element of statement.elements) {
      if (element.kind === "command" && element.fileRedirections > 0) compound.push("파일 리다이렉트");
      parts.push(classifyElement(element, options));
    }
  }

  let result = parts.reduce<Part>(
    (acc, part) => ({
      grade: heavier(acc.grade, part.grade),
      reason: SEVERITY[part.grade] > SEVERITY[acc.grade] ? part.reason : acc.reason,
      paths: [...acc.paths, ...part.paths],
    }),
    { grade: "read", reason: "", paths: [] },
  );
  if (compound.length > 0) {
    const label = `복합 명령(${[...new Set(compound)].join(", ")})`;
    result =
      SEVERITY[result.grade] >= SEVERITY.exec
        ? { ...result, reason: `${label} — ${result.reason}` }
        : { grade: "exec", reason: label, paths: result.paths };
  }
  return toClassification(result);
}

function toClassification(part: Part): Classification {
  const paths = [...new Set(part.paths)];
  return { grade: part.grade, reason: part.reason, ...(paths.length > 0 ? { paths } : {}) };
}

/** 실행 파일 이름을 비교용으로 맞춘다: 소문자, / 구분자, .exe·.cmd·.bat·.com 제거 */
export function normalizeCommandName(name: string): string {
  return name
    .toLowerCase()
    .replace(/\\/g, "/")
    .replace(/\.(exe|cmd|bat|com)$/, "");
}

function classifyElement(element: PipelineElement, options: ClassifyOptions): Part {
  if (element.kind !== "command") return undecidable(`식(${element.type})`);
  if (element.invocation !== "") return undecidable(`호출 연산자 ${element.invocation}`);
  const [head, ...rest] = element.elements;
  if (head?.kind !== "value" || head.value.kind !== "const") return undecidable("명령 이름이 상수가 아닙니다");
  for (const e of rest) {
    const value = e.kind === "param" ? e.arg : e.value;
    if (value?.kind === "dynamic") return undecidable(`변수·식 인자 ${value.text}`);
  }
  const name = normalizeCommandName(head.value.value);
  const tokens = rest.map(nativeToken);

  const verify = matchPrefix(name, tokens, options.verifyCommands, options, "verify", "검증 명령");
  if (verify !== undefined) return verify;

  // 형상 관리·패키지 관리자·이름으로 정한 위험 명령은 허용 명령 목록에 적어도 표대로 판정한다
  const tabled = VCS_COMMANDS[name] !== undefined || PACKAGE_MANAGERS[name] !== undefined || NAMED_GRADES[name] !== undefined;
  if (!tabled) {
    const allowed = matchPrefix(name, tokens, options.allowedCommands ?? [], options, "read", "허용 명령");
    if (allowed !== undefined) return allowed;
  }

  const cmdlet = lookupReadCmdlet(name);
  if (cmdlet !== undefined) return classifyReadCmdlet(name, cmdlet, rest, options);

  const vcs = VCS_COMMANDS[name];
  if (vcs !== undefined) return classifyVcs(name, tokens, options);

  const installs = PACKAGE_MANAGERS[name];
  if (installs !== undefined && tokens[0] !== undefined && installs.includes(tokens[0].toLowerCase())) {
    return { grade: "network", reason: `패키지 설치·게시(${name} ${tokens[0]})`, paths: [] };
  }

  const named = NAMED_GRADES[name];
  if (named !== undefined) return { grade: named.grade, reason: `${named.reason}(${name})`, paths: [] };

  if (name.includes("/")) return execPart(`경로로 지정한 실행 파일(${head.value.value})`);
  return execPart(`허용 목록에 없는 명령(${name})`);
}

/** 네이티브 명령에 넘어가는 모양의 토큰 */
function nativeToken(e: CommandElement): string {
  if (e.kind === "value") return e.value.kind === "const" ? e.value.value : e.value.text;
  const arg = e.arg === undefined ? "" : `:${e.arg.kind === "const" ? e.arg.value : e.arg.text}`;
  return `-${e.name}${arg}`;
}

/** 명령 목록과 앞부분이 맞으면 grade. 뒤에 붙는 인자는 프로젝트 안 경로만(옵션 모양 -x 는 받지 않는다) */
function matchPrefix(
  name: string,
  tokens: string[],
  commands: readonly string[],
  options: ClassifyOptions,
  grade: "verify" | "read",
  label: string,
): Part | undefined {
  let partial: Part | undefined;
  for (const command of commands) {
    const [vName, ...vArgs] = command.trim().split(/\s+/);
    if (vName === undefined || normalizeCommandName(vName) !== name) continue;
    if (tokens.length < vArgs.length || vArgs.some((a, i) => a !== tokens[i])) continue;
    const extra = tokens.slice(vArgs.length);
    const paths: string[] = [];
    const bad = extra.find((token) => token.startsWith("-") || checkPath(token, options, paths) !== undefined);
    if (bad === undefined) return { grade, reason: `${label}(${command})`, paths: grade === "read" ? paths : [] };
    partial ??= execPart(`${label}(${command})에 허용하지 않는 인자 ${bad}`);
  }
  return partial;
}

function lookupReadCmdlet(name: string): [string, ReadCmdlet] | undefined {
  for (const [cmdlet, spec] of Object.entries(READ_CMDLETS)) {
    if (cmdlet === name || spec.aliases.includes(name)) return [cmdlet, spec];
  }
  return undefined;
}

/** PowerShell 매개변수 이름: 정확히 같거나, 허용 목록 안에서 하나로 정해지는 접두어 */
function resolveParam(name: string, candidates: readonly string[]): string | undefined {
  const lower = name.toLowerCase();
  if (candidates.includes(lower)) return lower;
  const matches = candidates.filter((c) => c.startsWith(lower));
  return matches.length === 1 ? matches[0] : undefined;
}

function classifyReadCmdlet(
  name: string,
  [cmdlet, spec]: [string, ReadCmdlet],
  elements: CommandElement[],
  options: ClassifyOptions,
): Part {
  const paths: string[] = [];
  const all = [...spec.pathParams, ...spec.switches, ...spec.valueParams];
  let positional = 0;
  for (let i = 0; i < elements.length; i++) {
    const e = elements[i];
    if (e === undefined) break;
    if (e.kind === "param") {
      const param = resolveParam(e.name, all);
      if (param === undefined) return execPart(`${cmdlet} 의 허용하지 않는 매개변수 -${e.name}`);
      if (spec.switches.includes(param)) continue;
      let value = e.arg?.kind === "const" ? e.arg.value : undefined;
      if (value === undefined) {
        const next = elements[i + 1];
        if (next?.kind !== "value" || next.value.kind !== "const") return execPart(`-${e.name} 의 값이 없습니다`);
        value = next.value.value;
        i++;
      }
      if (spec.pathParams.includes(param)) {
        const problem = checkPath(value, options, paths, true);
        if (problem !== undefined) return execPart(problem);
      }
      continue;
    }
    const value = e.value.kind === "const" ? e.value.value : "";
    const isValue = spec.positionalAreValues === true || positional < (spec.leadingValues ?? 0);
    positional++;
    if (isValue) continue;
    const problem = checkPath(value, options, paths, true);
    if (problem !== undefined) return execPart(problem);
  }
  return { grade: "read", reason: `조회 명령(${name})`, paths };
}

function classifyVcs(name: string, tokens: string[], options: ClassifyOptions): Part {
  const vcs = VCS_COMMANDS[name];
  if (vcs === undefined) return execPart(name);
  const [first, ...rest] = tokens;
  if (first === undefined) return { grade: "read", reason: `${name} 도움말`, paths: [] };
  if (first.startsWith("-")) return execPart(`${name} 하위 명령 앞의 전역 옵션(${first})은 허용하지 않습니다`);
  const sub = name === "svn" ? (SVN_ALIASES[first.toLowerCase()] ?? first.toLowerCase()) : first.toLowerCase();
  const spec = vcs.subcommands[sub];
  if (spec === undefined) return { grade: vcs.fallback, reason: `${name} ${sub}`, paths: [] };
  if (spec.grade !== "read") {
    return { grade: spec.grade, reason: spec.reason === undefined ? `${name} ${sub}` : `${spec.reason}(${name} ${sub})`, paths: [] };
  }
  const allowed = spec.options ?? [];
  const valueOptions = spec.valueOptions ?? [];
  const paths: string[] = [];
  let afterDashDash = false;
  for (let i = 0; i < rest.length; i++) {
    const token = rest[i] ?? "";
    if (!afterDashDash && token.startsWith("-")) {
      if (token === "--") {
        afterDashDash = true;
        continue;
      }
      const ok =
        allowed.includes(token) ||
        allowed.some((o) => o.endsWith("=") && token.startsWith(o) && token.length > o.length) ||
        (name === "git" && sub === "log" && /^-\d+$/.test(token));
      if (!ok) return execPart(`${name} ${sub} 의 허용하지 않는 옵션 ${token}`);
      if (valueOptions.includes(token)) i++;
      continue;
    }
    if (spec.positional !== undefined) {
      const first = token.toLowerCase();
      const grade = spec.positional.first?.[first] ?? spec.positional.grade;
      return { grade, reason: `${spec.positional.reason}(${name} ${sub} ${token})`, paths: [] };
    }
    const problem = checkPath(token, options, paths, false);
    if (problem !== undefined) return execPart(problem);
  }
  if (name === "svn" && options.svnServerQueries === false && (sub === "log" || rest.some((t) => t === "-u" || t === "--show-updates"))) {
    return { grade: "network", reason: `SVN 서버 조회 — 설정에서 자동 실행을 껐습니다(svn ${sub})`, paths };
  }
  return { grade: "read", reason: `형상 관리 조회(${name} ${sub})`, paths };
}

/**
 * 인자가 프로젝트 안의 읽을 수 있는 경로인지 본다. 문제가 있으면 이유를 돌려준다.
 * PowerShell 경로는 ~(홈)·와일드카드([ ] * ?)를 해석하므로 그 표기를 막는다.
 */
function checkPath(value: string, options: ClassifyOptions, paths: string[], powershell = true): string | undefined {
  if (powershell && (/^~/.test(value) || /[*?[\]`]/.test(value))) {
    return `와일드카드·~ 가 든 경로는 자동으로 허용하지 않습니다(${value})`;
  }
  try {
    const { rel } = options.fs.resolve(value, "read", options.cwd ?? "");
    paths.push(rel === "" ? "." : rel);
    return undefined;
  } catch (error) {
    if (error instanceof PathError) return error.message;
    throw error;
  }
}
