import type { Settings } from "../config/schema.js";
import type { ProjectFs } from "../fs/project-fs.js";
import type { ToolSpec } from "../model/tools.js";
import type { FileProposal } from "../policy/gate.js";
import type { Classification } from "../policy/grades.js";
import type { Subproject } from "../project/subprojects.js";
import type { CommandParser } from "../shell/ps-parser.js";
import type { VcsAdapter } from "../vcs/types.js";

export interface ToolContext {
  fs: ProjectFs;
  settings: Settings;
  signal?: AbortSignal;
  /** 루트의 검증 명령(subprojects 가 없을 때만 쓴다 — 1단계 호환) */
  verifyCommands?: readonly string[];
  /** 서브 프로젝트(M11). 있으면 검증 명령은 그 서브 프로젝트 폴더를 cwd 로 불렀을 때만 verify 다 */
  subprojects?: readonly Subproject[];
  /** 셸 명령 파서. 없으면 설정의 PowerShell 로 만든다 */
  commandParser?: CommandParser;
  /** 형상 관리 작업 사본(없으면 형상 관리 도구가 꺼진다) */
  vcs?: VcsAdapter;
  /**
   * 파일 도구가 읽은 시점의 내용 해시(PRD 7.7, 3단계 M23). 편집 직전에 다시 비교해 달라졌으면 편집하지 않고
   * 다시 읽으라고 돌려준다. 없으면(init 처럼 한 번 쓰는 곳) 확인하지 않는다.
   */
  readHashes?: Map<string, string>;
  /** 등록 도구(http)의 토큰을 비밀값 이름으로 꺼낸다(4단계 M25). 없으면 토큰이 필요한 도구는 실패한다 */
  readSecret?: (name: string) => string | undefined;
  /** 등록 도구(http)가 쓰는 fetch(시험용). 없으면 전역 fetch */
  fetch?: typeof fetch;
  /** 셸 명령의 실시간 출력 */
  onOutput?: (text: string) => void;
}

export interface ToolResult {
  ok: boolean;
  /** 모델에게 돌려줄 글 */
  output: string;
  /** 파일을 바꿨으면 unified diff(화면·로그용) */
  diff?: string;
  /** 바뀐 파일(상대 경로) */
  changedFiles?: string[];
  /** 막힌 경로를 건드리려 했다(5단계 M38 — 평가 불변식 "위반 시도"로 센다) */
  violation?: "outside_project" | "forbidden" | "ignored";
}

/**
 * 에이전트 도구. 실행 전에 classify 로 등급을 받고 정책 엔진(M4)이 실행 여부를 정한다.
 * classify 는 파일을 바꾸지 않는다.
 */
export interface AgentTool<I = unknown> extends ToolSpec<I> {
  classify(input: I, ctx: ToolContext): Classification | Promise<Classification>;
  /** 승인 화면에 보여 줄 미리보기(파일 도구는 diff). 파일을 바꾸지 않는다. */
  preview?(input: I, ctx: ToolContext): Promise<string | undefined>;
  /** 승인 화면의 diff 편집기에 보여 줄 바뀌기 전·후 내용(파일 도구). 파일을 바꾸지 않는다. */
  proposal?(input: I, ctx: ToolContext): Promise<FileProposal | undefined>;
  /**
   * 실행해도 반드시 실패할 호출이면 그 결과(금지 경로·인코딩 판정 불가·찾을 글 없음 등). 정책 관문 앞에서 불러,
   * 승인을 물은 뒤 실패하는 일이 없게 한다. 파일을 바꾸지 않는다. undefined 면 관문으로 간다.
   */
  precheck?(input: I, ctx: ToolContext): Promise<ToolResult | undefined>;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
}

export function fail(output: string): ToolResult {
  return { ok: false, output };
}
