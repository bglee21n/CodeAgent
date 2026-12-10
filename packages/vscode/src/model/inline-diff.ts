/**
 * 인라인 편집 제안(UI 채팅 3단계)의 줄 비교와 묶음 위치 계산. VS Code API 를 쓰지 않는다.
 * 편집기에는 바뀐 묶음마다 "원래 줄(빨강) 다음에 새 줄(초록)"을 함께 넣고, 묶음별로 받기(원래 줄 지움)·버리기(새 줄 지움)를 한다.
 */

export type Segment = { kind: "same"; lines: string[] } | { kind: "change"; old: string[]; new: string[] };

/** 줄 단위 LCS 비교 → 같은 줄·바뀐 묶음의 차례 */
export function lineSegments(oldLines: readonly string[], newLines: readonly string[]): Segment[] {
  const n = oldLines.length;
  const m = newLines.length;
  // 앞뒤 같은 줄은 표를 만들지 않고 떼어 둔다
  let head = 0;
  while (head < n && head < m && oldLines[head] === newLines[head]) head++;
  let tail = 0;
  while (tail < n - head && tail < m - head && oldLines[n - 1 - tail] === newLines[m - 1 - tail]) tail++;
  const a = oldLines.slice(head, n - tail);
  const b = newLines.slice(head, m - tail);
  const rows = a.length + 1;
  const cols = b.length + 1;
  const table = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      table[i * cols + j] = a[i] === b[j] ? (table[(i + 1) * cols + j + 1] ?? 0) + 1 : Math.max(table[(i + 1) * cols + j] ?? 0, table[i * cols + j + 1] ?? 0);
    }
  }
  const out: Segment[] = [];
  const same = (line: string): void => {
    const last = out.at(-1);
    if (last?.kind === "same") last.lines.push(line);
    else out.push({ kind: "same", lines: [line] });
  };
  const change = (oldLine: string | undefined, newLine: string | undefined): void => {
    let last = out.at(-1);
    if (last?.kind !== "change") {
      last = { kind: "change", old: [], new: [] };
      out.push(last);
    }
    if (oldLine !== undefined) last.old.push(oldLine);
    if (newLine !== undefined) last.new.push(newLine);
  };
  for (const line of oldLines.slice(0, head)) same(line);
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      same(a[i] ?? "");
      i++;
      j++;
    } else if (j >= b.length || (i < a.length && (table[(i + 1) * cols + j] ?? 0) >= (table[i * cols + j + 1] ?? 0))) {
      change(a[i], undefined);
      i++;
    } else {
      change(undefined, b[j]);
      j++;
    }
  }
  for (const line of oldLines.slice(n - tail)) same(line);
  return out;
}

export interface Hunk {
  id: number;
  /** 편집기에서 원래 줄이 시작하는 줄(0부터) */
  start: number;
  old: string[];
  new: string[];
}

/** 편집기에 넣을 글(원래 줄 + 새 줄)과 묶음 위치. base 는 고른 영역의 첫 줄(0부터) */
export function mergedView(segments: readonly Segment[], base: number): { lines: string[]; hunks: Hunk[] } {
  const lines: string[] = [];
  const hunks: Hunk[] = [];
  for (const s of segments) {
    if (s.kind === "same") lines.push(...s.lines);
    else {
      hunks.push({ id: hunks.length + 1, start: base + lines.length, old: [...s.old], new: [...s.new] });
      lines.push(...s.old, ...s.new);
    }
  }
  return { lines, hunks };
}

/** 묶음 하나를 정리(받기: 원래 줄 지움, 버리기: 새 줄 지움)한 뒤 지울 줄 범위와 남은 묶음 */
export function resolveHunk(hunks: readonly Hunk[], id: number, accept: boolean): { remove: { start: number; count: number }; hunks: Hunk[] } | undefined {
  const h = hunks.find((x) => x.id === id);
  if (h === undefined) return undefined;
  const remove = accept ? { start: h.start, count: h.old.length } : { start: h.start + h.old.length, count: h.new.length };
  const rest = hunks.filter((x) => x.id !== id).map((x) => (x.start > h.start ? { ...x, start: x.start - remove.count } : x));
  return { remove, hunks: rest };
}

/** 편집기를 사용자가 직접 고쳤을 때: 묶음 밖이면 위치만 옮기고, 묶음에 닿으면 undefined(제안 표시를 끝낸다) */
export function shiftHunks(hunks: readonly Hunk[], change: { startLine: number; endLine: number; addedLines: number }): Hunk[] | undefined {
  const delta = change.addedLines - (change.endLine - change.startLine);
  const out: Hunk[] = [];
  for (const h of hunks) {
    const end = h.start + h.old.length + h.new.length; // 끝 줄 다음
    if (change.endLine < h.start) out.push({ ...h, start: h.start + delta });
    else if (change.startLine >= end) out.push(h);
    else return undefined;
  }
  return out;
}
