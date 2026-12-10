/** 검색·치환 편집 규칙(PRD 15.2). 찾을 원문이 정확히 한 번 나와야 한다. 순수 함수. */

export type EditResult = { ok: true; text: string; line: number } | { ok: false; error: string };

function countOccurrences(haystack: string, needle: string): { count: number; first: number } {
  let count = 0;
  let first = -1;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    if (first < 0) first = at;
    count++;
    from = at + 1;
  }
  return { count, first };
}

export function applyEdit(text: string, oldText: string, newText: string): EditResult {
  if (oldText === "") return { ok: false, error: "old_text 가 비어 있습니다. 새 파일은 write_file 로 만드세요." };
  if (oldText === newText) return { ok: false, error: "old_text 와 new_text 가 같습니다." };
  const { count, first } = countOccurrences(text, oldText);
  if (count === 0) {
    const hint = closestHint(text, oldText);
    return {
      ok: false,
      error:
        hint === undefined
          ? "old_text 를 파일에서 찾을 수 없습니다. read_file 로 현재 내용을 다시 읽고 공백·들여쓰기까지 그대로 옮겨 적으세요."
          : `old_text 를 파일에서 찾을 수 없습니다. ${hint}\n위 지금 내용을 그대로 옮겨 old_text 를 다시 만드세요(기억한 옛 내용으로 다시 보내지 마세요).`,
    };
  }
  if (count > 1) {
    return { ok: false, error: `old_text 가 ${count}번 나옵니다. 앞뒤 줄을 더 넣어 한 곳만 가리키게 하세요.` };
  }
  const line = text.slice(0, first).split("\n").length;
  return { ok: true, text: text.slice(0, first) + newText + text.slice(first + oldText.length), line };
}

const HINT_LINES = 16;

/**
 * 못 찾은 old_text 와 가장 가까운 곳을 알려 준다(작은 모델이 기억한 옛 내용으로 같은 편집을 되풀이하지 않게).
 * 앞뒤 공백을 무시하고 old_text 의 첫 줄부터 가장 길게 이어서 맞는 곳을 찾는다. 없으면 old_text 의 한 줄이라도 나오는 곳.
 */
function closestHint(text: string, oldText: string): string | undefined {
  const lines = text.split("\n");
  const want = oldText.split("\n");
  const norm = (s: string): string => s.trim();
  let best = { at: -1, len: 0 };
  for (let i = 0; i < lines.length; i++) {
    let k = 0;
    while (k < want.length && i + k < lines.length && norm(lines[i + k] ?? "") === norm(want[k] ?? "")) k++;
    if (k > best.len) best = { at: i, len: k };
  }
  const show = (from: number, count: number): string => {
    const end = Math.min(lines.length, from + count);
    const body = lines
      .slice(from, end)
      .map((l, j) => `${from + j + 1}\t${l.length > 200 ? `${l.slice(0, 200)}…` : l}`)
      .join("\n");
    return `지금 파일 ${from + 1}~${end}번째 줄:\n${body}`;
  };
  const span = Math.min(HINT_LINES, Math.max(want.length + 2, 6));
  // 빈 줄·짧은 괄호 한 줄만 맞은 것은 단서가 못 된다
  if (best.len >= 2 || (best.len === 1 && norm(want[0] ?? "").length >= 6)) {
    if (best.len === want.length) return `앞뒤 공백·들여쓰기만 다른 곳이 ${best.at + 1}번째 줄에 있습니다. ${show(best.at, span)}`;
    return `old_text 의 처음 ${best.len}줄은 ${best.at + 1}번째 줄부터 같지만 ${best.len + 1}번째 줄부터 다릅니다. ${show(best.at, span)}`;
  }
  for (const w of want) {
    if (norm(w).length < 6) continue;
    const at = lines.findIndex((l) => norm(l) === norm(w));
    if (at >= 0) return `old_text 의 한 줄 "${norm(w).slice(0, 80)}" 은(는) ${at + 1}번째 줄에 있습니다. ${show(Math.max(0, at - 2), span)}`;
  }
  return undefined;
}

