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
    return {
      ok: false,
      error: "old_text 를 파일에서 찾을 수 없습니다. read_file 로 현재 내용을 다시 읽고 공백·들여쓰기까지 그대로 옮겨 적으세요.",
    };
  }
  if (count > 1) {
    return { ok: false, error: `old_text 가 ${count}번 나옵니다. 앞뒤 줄을 더 넣어 한 곳만 가리키게 하세요.` };
  }
  const line = text.slice(0, first).split("\n").length;
  return { ok: true, text: text.slice(0, first) + newText + text.slice(first + oldText.length), line };
}
