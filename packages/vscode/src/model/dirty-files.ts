/**
 * 사용자 동시 편집(3단계 M23, PRD 7.7) — VS Code 없이 시험하는 순수 함수.
 * 코어는 프로젝트 기준 상대 경로('/' 구분)로 묻고, 편집기는 절대 경로를 안다.
 */

/** 절대 경로 → 프로젝트 기준 상대 경로('/' 구분). 프로젝트 밖이면 undefined. Windows 는 대소문자를 가리지 않는다 */
export function relativeTo(root: string, abs: string, caseInsensitive = true): string | undefined {
  const norm = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const r = norm(root);
  const a = norm(abs);
  const same = (x: string, y: string): boolean => (caseInsensitive ? x.toLowerCase() === y.toLowerCase() : x === y);
  if (a.length <= r.length || !same(a.slice(0, r.length), r) || a[r.length] !== "/") return undefined;
  return a.slice(r.length + 1);
}

/** 물은 경로 가운데 편집기에서 저장하지 않은 것(물은 경로 표기 그대로 돌려준다) */
export function dirtyAmong(asked: readonly string[], dirtyRel: readonly string[], caseInsensitive = true): string[] {
  const key = (p: string): string => (caseInsensitive ? p.replace(/\\/g, "/").toLowerCase() : p.replace(/\\/g, "/"));
  const set = new Set(dirtyRel.map(key));
  return asked.filter((p) => set.has(key(p)));
}

export const SAVE_AND_CONTINUE = "저장 후 진행";
export const CANCEL_AGENT_EDIT = "에이전트 수정 취소";

/** 확인 알림 문구 */
export function overwriteMessage(paths: readonly string[]): string {
  const list = paths.length <= 3 ? paths.join(", ") : `${paths.slice(0, 3).join(", ")} 외 ${paths.length - 3}개`;
  return `CodeAgent: 에이전트가 고치려는 파일에 저장하지 않은 변경이 있습니다 — ${list}. 저장한 뒤 진행할까요, 에이전트 수정을 취소할까요?`;
}
