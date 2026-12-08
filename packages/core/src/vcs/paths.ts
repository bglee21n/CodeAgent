import { PathError, type ProjectFs } from "../fs/project-fs.js";
import type { StatusEntry } from "./types.js";

/**
 * 모델이 준 경로를 프로젝트 기준 상대 경로로 맞추고, 프로젝트 밖·.agentignore 대상은 뺀다.
 * 지워진 파일도 다룰 수 있게 읽기 해석(존재하지 않아도 되는)을 쓴다.
 */
export function projectPaths(fs: ProjectFs, paths: readonly string[]): string[] {
  const result: string[] = [];
  for (const p of paths) {
    try {
      const { rel } = fs.resolve(p, "read");
      if (rel !== "") result.push(rel);
    } catch (error) {
      if (!(error instanceof PathError)) throw error;
    }
  }
  return [...new Set(result)];
}

/** diff 앞에 붙이는 추적하지 않는 새 파일 목록 */
export function listUntracked(fs: ProjectFs, status: StatusEntry[], only?: readonly string[]): string {
  const wanted = only === undefined ? undefined : new Set(projectPaths(fs, only));
  const files = status
    .filter((s) => s.kind === "untracked" && !fs.isAgentIgnored(s.path))
    .map((s) => s.path)
    .filter((p) => wanted === undefined || wanted.has(p));
  return files.length === 0 ? "" : `# 추적하지 않는 새 파일: ${files.join(", ")}\n`;
}
