/**
 * 넥사크로 문서·예제 검색(4단계 M29) — 순수 함수: 조각내기, 토큰화, BM25, 컴포넌트·속성 목록 뽑기.
 * 어휘 검색을 먼저 쓴다(넥사크로 질문은 API 이름이 많다 — 계획 8장). 임베딩은 검색 평가가 기준에 못 미칠 때만.
 * 토큰: 영문 식별자(소문자, camelCase 조각 함께)와 숫자, 한글은 음절 2-gram(한 음절짜리 낱말은 그대로).
 */

export type ChunkKind = "doc" | "example";

export interface Chunk {
  kind: ChunkKind;
  /** 출처 폴더 기준 상대 경로('/' 구분) */
  source: string;
  title: string;
  /** 출처 파일에서 시작 줄(1부터) */
  line: number;
  text: string;
}

/** 조각 글 상한(자). 넘으면 나눈다 */
export const CHUNK_CHARS = 1800;

// ---------------------------------------------------------------- 토큰화

const HANGUL = /[가-힣]+/g;
const WORD = /[A-Za-z_$][A-Za-z0-9_$]*|[0-9]+/g;

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(WORD)) {
    const word = m[0];
    const lower = word.toLowerCase();
    if (lower.length < 2 && !/[0-9]/.test(lower)) continue;
    out.push(lower);
    // camelCase·snake_case 조각(addColumn → add, column)
    const parts = word
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
      .split(/[\s_$]+/)
      .map((p) => p.toLowerCase())
      .filter((p) => p.length >= 2);
    if (parts.length > 1) out.push(...parts);
  }
  for (const m of text.matchAll(HANGUL)) {
    const run = m[0];
    if (run.length === 1) {
      out.push(run);
      continue;
    }
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  return out;
}

/**
 * 질의의 한국어 낱말 → 넥사크로 영문 이름(질의에만 붙인다 — 문서는 영문 API 이름으로 적혀 있는데 질문은 "콤보"·"그리드"로 온다).
 * 유사도가 아니라 고정 표다. 검색 평가로 효과를 잰 뒤 넣었다(4단계 계획 10장 M29).
 */
export const QUERY_ALIASES: Readonly<Record<string, string>> = {
  데이터셋: "dataset",
  그리드: "grid",
  콤보: "combo",
  버튼: "button",
  단추: "button",
  입력칸: "edit",
  에디트: "edit",
  달력: "calendar",
  캘린더: "calendar",
  팝업: "popup",
  엑셀: "excel",
  트랜잭션: "transaction",
  더블클릭: "dblclick",
  클릭: "click",
  엔터: "enter keycode",
  타이머: "timer",
  필터: "filter",
};

/** 질의 글에 별칭 영문 이름을 덧붙인다 */
export function expandQuery(query: string): string {
  const extra = Object.entries(QUERY_ALIASES)
    .filter(([ko]) => query.includes(ko))
    .map(([, en]) => en);
  return extra.length === 0 ? query : `${query} ${extra.join(" ")}`;
}

// ---------------------------------------------------------------- 조각내기

/** 긴 글을 줄 경계에서 상한 이하로 나눈다 */
function splitLong(base: Omit<Chunk, "text" | "line">, text: string, line: number): Chunk[] {
  const lines = text.split("\n");
  const out: Chunk[] = [];
  let buf: string[] = [];
  let start = line;
  let size = 0;
  let part = 1;
  const flush = (): void => {
    const body = buf.join("\n").trim();
    if (body !== "") out.push({ ...base, title: part === 1 ? base.title : `${base.title} (${part})`, line: start, text: body });
    if (body !== "") part++;
    buf = [];
    size = 0;
  };
  lines.forEach((l, i) => {
    if (size + l.length > CHUNK_CHARS && buf.length > 0) {
      flush();
      start = line + i;
    }
    buf.push(l.length > CHUNK_CHARS ? l.slice(0, CHUNK_CHARS) : l);
    size += l.length + 1;
  });
  flush();
  return out;
}

/** HTML 을 제목 표시(#)가 있는 글로: 스크립트·스타일 제거, h1~h4 → #, 목록·표 칸 → 줄, 나머지 태그 제거 */
export function htmlToText(html: string): string {
  const entity: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
  return html
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<h([1-4])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => `\n${"#".repeat(Number(level))} ${inner.replace(/<[^>]+>/g, "").trim()}\n`)
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<t[dh]\b[^>]*>/gi, " | ")
    .replace(/<(br|p|div|tr|pre|table|ul|ol)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, body: string) => {
      if (body.startsWith("#x") || body.startsWith("#X")) return String.fromCodePoint(Number.parseInt(body.slice(2), 16));
      if (body.startsWith("#")) return String.fromCodePoint(Number.parseInt(body.slice(1), 10));
      return entity[body.toLowerCase()] ?? m;
    })
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n");
}

/** 문서(Markdown·HTML 을 바꾼 글·텍스트): 제목(# … ####) 단위. 제목이 없으면 파일 하나 */
export function chunkDoc(source: string, text: string): Chunk[] {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const fileTitle = source.replace(/^.*\//, "").replace(/\.[^.]+$/, "");
  const out: Chunk[] = [];
  let title = fileTitle;
  let parents: string[] = [];
  let start = 1;
  let buf: string[] = [];
  const flush = (): void => {
    const body = buf.join("\n").trim();
    if (body !== "") out.push(...splitLong({ kind: "doc", source, title }, `${title}\n${body}`, start));
    buf = [];
  };
  lines.forEach((l, i) => {
    const h = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(l);
    if (h === null) {
      buf.push(l);
      return;
    }
    flush();
    const level = (h[1] ?? "#").length;
    parents = [...parents.slice(0, level - 1), h[2] ?? ""];
    // 상위 제목을 붙인다("Dataset > addColumn") — 하위 절만으로는 무엇의 메서드인지 모른다
    title = parents.filter((p) => p !== "").join(" > ");
    start = i + 1;
  });
  flush();
  return out;
}

const FUNCTION_START = /^\s*this\s*\.\s*([A-Za-z_$][\w$]*)\s*=\s*function\b|^\s*function\s+([A-Za-z_$][\w$]*)\s*\(/;

/** 스크립트 글을 함수 단위로(함수 앞부분은 버리지 않고 첫 조각에) */
function chunkFunctions(source: string, script: string, firstLine: number, prefix: string): Chunk[] {
  const lines = script.replace(/\r\n/g, "\n").split("\n");
  const out: Chunk[] = [];
  let name = `${prefix} 스크립트`;
  let start = firstLine;
  let buf: string[] = [];
  const flush = (): void => {
    const body = buf.join("\n").trim();
    if (body !== "") out.push(...splitLong({ kind: "example", source, title: name }, body, start));
    buf = [];
  };
  lines.forEach((l, i) => {
    const m = FUNCTION_START.exec(l);
    if (m !== null) {
      flush();
      name = `${prefix} ${m[1] ?? m[2] ?? ""}`;
      start = firstLine + i;
    }
    buf.push(l);
  });
  flush();
  return out;
}

/** 예제 화면(xfdl): 폼 구조 한 조각 + Script 의 함수마다 한 조각. xjs 는 함수마다 */
export function chunkExample(source: string, text: string): Chunk[] {
  const normalized = text.replace(/\r\n/g, "\n");
  const name = source.replace(/^.*\//, "");
  if (!name.toLowerCase().endsWith(".xfdl")) return chunkFunctions(source, normalized, 1, name);
  const scriptAt = normalized.search(/<Script\b/);
  const formPart = scriptAt < 0 ? normalized : normalized.slice(0, scriptAt);
  const out = splitLong({ kind: "example", source, title: `${name} 폼 구성` }, formPart, 1);
  if (scriptAt >= 0) {
    const open = normalized.indexOf(">", scriptAt) + 1;
    const close = normalized.indexOf("</Script>", open);
    const body = normalized.slice(open, close < 0 ? undefined : close).replace(/^\s*<!\[CDATA\[/, "").replace(/\]\]>\s*$/, "");
    const line = normalized.slice(0, open).split("\n").length;
    out.push(...chunkFunctions(source, body, line, name));
  }
  return out;
}

// ---------------------------------------------------------------- BM25

export interface SearchIndexData {
  chunks: Chunk[];
  /** 토큰 → [조각 번호, 빈도] */
  postings: Record<string, [number, number][]>;
  lengths: number[];
  avgLength: number;
}

export function buildIndex(chunks: Chunk[]): SearchIndexData {
  const postings: Record<string, [number, number][]> = {};
  const lengths: number[] = [];
  chunks.forEach((c, i) => {
    const tokens = tokenize(`${c.title}\n${c.text}`);
    lengths.push(tokens.length);
    const tf = new Map<string, number>();
    for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
    for (const [t, n] of tf) (postings[t] ??= []).push([i, n]);
  });
  const avgLength = lengths.length === 0 ? 0 : lengths.reduce((a, b) => a + b, 0) / lengths.length;
  return { chunks, postings, lengths, avgLength };
}

export interface SearchHit {
  chunk: Chunk;
  score: number;
}

const K1 = 1.2;
const B = 0.75;

export function search(index: SearchIndexData, query: string, options: { limit?: number; kind?: ChunkKind; aliases?: boolean } = {}): SearchHit[] {
  const n = index.chunks.length;
  if (n === 0) return [];
  const scores = new Map<number, number>();
  for (const t of new Set(tokenize(options.aliases === false ? query : expandQuery(query)))) {
    const list = index.postings[t];
    if (list === undefined) continue;
    const idf = Math.log(1 + (n - list.length + 0.5) / (list.length + 0.5));
    for (const [i, tf] of list) {
      const len = index.lengths[i] ?? 0;
      const s = (idf * tf * (K1 + 1)) / (tf + K1 * (1 - B + (B * len) / (index.avgLength || 1)));
      scores.set(i, (scores.get(i) ?? 0) + s);
    }
  }
  return [...scores]
    .filter(([i]) => options.kind === undefined || index.chunks[i]?.kind === options.kind)
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, options.limit ?? 5)
    .flatMap(([i, score]) => {
      const chunk = index.chunks[i];
      return chunk === undefined ? [] : [{ chunk, score }];
    });
}

// ---------------------------------------------------------------- 컴포넌트·속성 목록(린트 규칙 6)

const MEMBER_HEADINGS = /^(속성|이벤트|property|properties|event|events)$/i;
const OTHER_HEADINGS = /^(메서드|메소드|method|methods|개요|overview|예제|example|examples|참고|see also)$/i;
const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 문서에서 컴포넌트·속성 목록을 뽑는다(최선 노력 — 이 목록으로 하는 린트는 경고뿐이다).
 * "Button" 또는 "Button 컴포넌트"·"Button Component" 같은 제목이 컴포넌트를 열고, 그 아래 "속성"·"이벤트" 절의
 * 하위 제목·목록 첫 낱말·표 첫 칸 식별자를 속성으로 센다. 같은 수준 이상의 다른 제목이 나오면 닫는다.
 */
export function extractCatalog(docs: readonly { source: string; text: string }[]): Map<string, Set<string>> {
  const catalog = new Map<string, Set<string>>();
  for (const doc of docs) {
    let component: { name: string; level: number } | undefined;
    let members: { level: number } | undefined;
    for (const raw of doc.text.replace(/\r\n/g, "\n").split("\n")) {
      const h = /^(#{1,4})\s+(.+?)\s*#*\s*$/.exec(raw);
      if (h !== null) {
        const level = (h[1] ?? "#").length;
        const title = (h[2] ?? "").trim();
        if (component !== undefined && level <= component.level) component = undefined;
        if (members !== undefined && level <= members.level) members = undefined;
        const comp = /^([A-Z][A-Za-z0-9]+)(?:\s+(?:컴포넌트|component|오브젝트|object))?$/i.exec(title);
        if (component === undefined && comp !== null && comp[1] !== undefined) {
          component = { name: comp[1], level };
          if (!catalog.has(comp[1])) catalog.set(comp[1], new Set(["id"]));
          continue;
        }
        if (component !== undefined && MEMBER_HEADINGS.test(title)) {
          members = { level };
          continue;
        }
        if (component !== undefined && OTHER_HEADINGS.test(title)) {
          members = undefined;
          continue;
        }
        if (component !== undefined && members !== undefined && IDENT.test(title)) catalog.get(component.name)?.add(title);
        continue;
      }
      if (component === undefined || members === undefined) continue;
      const item = /^\s*[-*]\s+`?([A-Za-z_][A-Za-z0-9_]*)`?/.exec(raw) ?? /^\s*\|\s*`?([A-Za-z_][A-Za-z0-9_]*)`?\s*\|/.exec(raw);
      if (item?.[1] !== undefined) catalog.get(component.name)?.add(item[1]);
    }
  }
  // 속성을 하나도 못 뽑은 컴포넌트는 뺀다(목록으로 쓰면 모든 속성이 경고가 된다)
  for (const [name, props] of catalog) if (props.size <= 1) catalog.delete(name);
  return catalog;
}
