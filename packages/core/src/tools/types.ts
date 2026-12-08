import type { Settings } from "../config/schema.js";
import type { ProjectFs } from "../fs/project-fs.js";
import type { ToolSpec } from "../model/tools.js";
import type { Classification } from "../policy/grades.js";

export interface ToolContext {
  fs: ProjectFs;
  settings: Settings;
  signal?: AbortSignal;
}

export interface ToolResult {
  ok: boolean;
  /** 모델에게 돌려줄 글 */
  output: string;
  /** 파일을 바꿨으면 unified diff(화면·로그용) */
  diff?: string;
  /** 바뀐 파일(상대 경로) */
  changedFiles?: string[];
}

/**
 * 에이전트 도구. 실행 전에 classify 로 등급을 받고 정책 엔진(M4)이 실행 여부를 정한다.
 * classify 는 파일을 바꾸지 않는다.
 */
export interface AgentTool<I = unknown> extends ToolSpec<I> {
  classify(input: I, ctx: ToolContext): Classification;
  run(input: I, ctx: ToolContext): Promise<ToolResult>;
}

export function fail(output: string): ToolResult {
  return { ok: false, output };
}
