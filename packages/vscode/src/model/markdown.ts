/**
 * 채팅 답변의 마크다운(일부)을 블록·인라인 나무로 푼다. 웹뷰는 이 나무를 DOM 노드(textContent)로만 그린다 —
 * innerHTML 을 쓰지 않으므로 모델 출력에 든 HTML 은 글자 그대로 보인다.
 *
 * 다루는 것: 제목(#~######), 코드 블록(``` · ~~~, 스트리밍 중 닫히지 않은 블록 포함), 목록(-·*·+·1.), 인용(>),
 * 가로줄(---), 문단(줄바꿈 유지), 인라인 코드·굵게·기울임·링크([글](주소)).
 */

export type Inline =
  | { t: "text"; v: string }
  | { t: "code"; v: string }
  | { t: "bold"; c: Inline[] }
  | { t: "em"; c: Inline[] }
  | { t: "link"; c: Inline[]; href: string };

export interface ListItem {
  /** 들여쓰기 깊이(0부터) */
  depth: number;
  c: Inline[];
}

export type Block =
  | { t: "h"; level: number; c: Inline[] }
  | { t: "p"; c: Inline[] }
  | { t: "code"; lang: string; text: string; /** 닫는 펜스가 아직 없다(스트리밍 중) */ open: boolean }
  | { t: "ul"; items: ListItem[] }
  | { t: "ol"; start: number; items: ListItem[] }
  | { t: "quote"; c: Inline[] }
  | { t: "hr" };

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^`\s]*)[^`]*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const HR = /^ {0,3}([-*_])(\s*\1){2,}\s*$/;

export function parseMarkdown(text: string): Block[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  const flush = (): void => {
    if (para.length > 0) blocks.push({ t: "p", c: parseInline(para.join("\n")) });
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const fence = FENCE.exec(line);
    if (fence !== null) {
      flush();
      const marker = fence[1] ?? "```";
      const body: string[] = [];
      let open = true;
      for (i++; i < lines.length; i++) {
        const l = lines[i] ?? "";
        const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(l)?.[1];
        if (close !== undefined && close[0] === marker[0] && close.length >= marker.length) {
          open = false;
          break;
        }
        body.push(l);
      }
      blocks.push({ t: "code", lang: fence[2] ?? "", text: body.join("\n"), open });
      continue;
    }
    if (line.trim() === "") {
      flush();
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading !== null) {
      flush();
      blocks.push({ t: "h", level: heading[1]?.length ?? 1, c: parseInline(heading[2] ?? "") });
      continue;
    }
    if (HR.test(line) && para.length === 0) {
      blocks.push({ t: "hr" });
      continue;
    }
    const bullet = BULLET.exec(line);
    const ordered = bullet === null ? ORDERED.exec(line) : null;
    if (bullet !== null || ordered !== null) {
      flush();
      const kind = bullet !== null ? "ul" : "ol";
      const indent = (bullet?.[1] ?? ordered?.[1] ?? "").replace(/\t/g, "  ").length;
      const item: ListItem = { depth: Math.floor(indent / 2), c: parseInline(bullet?.[2] ?? ordered?.[3] ?? "") };
      const last = blocks.at(-1);
      if (last !== undefined && last.t === kind) last.items.push(item);
      else if (kind === "ul") blocks.push({ t: "ul", items: [item] });
      else blocks.push({ t: "ol", start: Number(ordered?.[2] ?? "1"), items: [item] });
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote !== null) {
      flush();
      const last = blocks.at(-1);
      const content = quote[1] ?? "";
      if (last !== undefined && last.t === "quote") last.c.push({ t: "text", v: "\n" }, ...parseInline(content));
      else blocks.push({ t: "quote", c: parseInline(content) });
      continue;
    }
    // 목록 항목이 이어지는 줄(들여쓴 글)
    const last = blocks.at(-1);
    if (para.length === 0 && /^\s{2,}\S/.test(line) && last !== undefined && (last.t === "ul" || last.t === "ol")) {
      const item = last.items.at(-1);
      if (item !== undefined) {
        item.c.push({ t: "text", v: "\n" }, ...parseInline(line.trim()));
        continue;
      }
    }
    para.push(line);
  }
  flush();
  return blocks;
}

/** 인라인: `코드` 는 그대로, **굵게**, *기울임*·_기울임_, [글](주소) */
export function parseInline(text: string): Inline[] {
  const out: Inline[] = [];
  let buf = "";
  const push = (node: Inline): void => {
    if (buf !== "") out.push({ t: "text", v: buf });
    buf = "";
    out.push(node);
  };
  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\" && i + 1 < text.length && /[\\`*_[\]()#>-]/.test(text[i + 1] ?? "")) {
      buf += text[i + 1];
      i += 2;
      continue;
    }
    if (ch === "`") {
      const run = /^`+/.exec(text.slice(i))?.[0] ?? "`";
      const end = text.indexOf(run, i + run.length);
      if (end > i) {
        push({ t: "code", v: text.slice(i + run.length, end).replace(/^ (.*) $/, "$1") });
        i = end + run.length;
        continue;
      }
    }
    if ((ch === "*" || ch === "_") && text[i + 1] === ch) {
      const end = text.indexOf(ch + ch, i + 2);
      if (end > i + 2) {
        push({ t: "bold", c: parseInline(text.slice(i + 2, end)) });
        i = end + 2;
        continue;
      }
    }
    if (ch === "*" || ch === "_") {
      // 낱말 안의 _ (snake_case) 는 기울임이 아니다
      const prev = text[i - 1] ?? " ";
      const end = text.indexOf(ch, i + 1);
      if (end > i + 1 && text[i + 1] !== " " && text[end - 1] !== " " && !(ch === "_" && /\w/.test(prev)) && !(ch === "_" && /\w/.test(text[end + 1] ?? " "))) {
        push({ t: "em", c: parseInline(text.slice(i + 1, end)) });
        i = end + 1;
        continue;
      }
    }
    if (ch === "[") {
      const m = /^\[([^\]\n]+)\]\(([^)\s]+)\)/.exec(text.slice(i));
      if (m !== null) {
        push({ t: "link", c: parseInline(m[1] ?? ""), href: m[2] ?? "" });
        i += m[0].length;
        continue;
      }
    }
    buf += ch;
    i++;
  }
  if (buf !== "") out.push({ t: "text", v: buf });
  return out;
}
