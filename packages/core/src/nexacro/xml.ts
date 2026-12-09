/**
 * 작은 XML 파서(4단계 M28) — xfdl 린트용. 외부 라이브러리를 쓰지 않는다(반입·오프라인 설치에 의존성을 늘리지 않고,
 * DTD·외부 엔티티를 아예 받지 않는다). 줄·열을 요소와 속성마다 남긴다. 첫 형식 오류에서 멈춘다.
 * 지원: XML 선언·처리 명령, 주석, CDATA, 요소·속성(' 또는 "), 기본 엔티티 5개와 문자 참조. DOCTYPE 은 오류.
 */

export interface XmlAttr {
  value: string;
  line: number;
  column: number;
}

export interface XmlElement {
  name: string;
  attrs: Map<string, XmlAttr>;
  children: XmlElement[];
  /** 글과 CDATA 를 이은 것(자식 요소 사이 글 포함) */
  text: string;
  line: number;
  column: number;
  /** CDATA 가 시작한 줄(Script 안 위치 계산용). 없으면 요소 줄 */
  textLine: number;
}

export interface XmlError {
  line: number;
  column: number;
  message: string;
}

export type XmlResult = { ok: true; root: XmlElement } | { ok: false; error: XmlError };

const NAME_START = /[A-Za-z_:À-￿]/;
const NAME_CHAR = /[A-Za-z0-9_:.\-·À-￿]/;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

class XmlParseError extends Error {
  constructor(
    readonly at: number,
    message: string,
  ) {
    super(message);
  }
}

export function parseXml(source: string): XmlResult {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  // 줄 시작 위치(줄·열 계산)
  const lineStarts = [0];
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) lineStarts.push(i + 1);
  const where = (at: number): { line: number; column: number } => {
    let lo = 0;
    let hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((lineStarts[mid] ?? 0) <= at) lo = mid;
      else hi = mid - 1;
    }
    return { line: lo + 1, column: at - (lineStarts[lo] ?? 0) + 1 };
  };

  let pos = 0;
  const fail = (message: string, at = pos): never => {
    throw new XmlParseError(at, message);
  };
  const startsWith = (s: string): boolean => text.startsWith(s, pos);
  const skipSpace = (): void => {
    while (pos < text.length && /\s/.test(text[pos] ?? "")) pos++;
  };
  const readName = (): string => {
    const start = pos;
    if (!NAME_START.test(text[pos] ?? "")) fail("이름이 와야 합니다");
    pos++;
    while (pos < text.length && NAME_CHAR.test(text[pos] ?? "")) pos++;
    return text.slice(start, pos);
  };
  const decode = (raw: string, at: number): string =>
    raw.replace(/&([^;&\s<]*);?/g, (match, body: string, offset: number) => {
      if (!match.endsWith(";")) fail("& 뒤에 ; 로 끝나는 참조가 와야 합니다(& 는 &amp; 로)", at + offset);
      if (body.startsWith("#x")) {
        const code = Number.parseInt(body.slice(2), 16);
        if (Number.isNaN(code)) fail(`잘못된 문자 참조: ${match}`, at + offset);
        return String.fromCodePoint(code);
      }
      if (body.startsWith("#")) {
        const code = Number.parseInt(body.slice(1), 10);
        if (Number.isNaN(code)) fail(`잘못된 문자 참조: ${match}`, at + offset);
        return String.fromCodePoint(code);
      }
      const value = ENTITIES[body];
      if (value === undefined) fail(`알 수 없는 엔티티: ${match}`, at + offset);
      return value ?? "";
    });

  /** 요소 밖(문서 앞뒤)의 선언·주석·공백 */
  const skipMisc = (): void => {
    for (;;) {
      skipSpace();
      if (startsWith("<?")) {
        const end = text.indexOf("?>", pos);
        if (end < 0) fail("처리 명령(<? ?>)이 닫히지 않았습니다");
        pos = end + 2;
      } else if (startsWith("<!--")) {
        const end = text.indexOf("-->", pos);
        if (end < 0) fail("주석이 닫히지 않았습니다");
        pos = end + 3;
      } else if (startsWith("<!DOCTYPE") || startsWith("<!doctype")) {
        fail("DOCTYPE 은 쓰지 않습니다(xfdl 에 필요 없고, 외부 엔티티를 읽지 않으려고 받지 않습니다)");
      } else return;
    }
  };

  const parseElement = (): XmlElement => {
    const open = pos;
    pos++; // <
    const name = readName();
    const { line, column } = where(open);
    const attrs = new Map<string, XmlAttr>();
    for (;;) {
      const before = pos;
      skipSpace();
      if (startsWith("/>")) {
        pos += 2;
        return { name, attrs, children: [], text: "", line, column, textLine: line };
      }
      if (startsWith(">")) {
        pos++;
        break;
      }
      if (pos >= text.length) fail(`<${name}> 시작 태그가 닫히지 않았습니다`, open);
      if (pos === before) fail(`<${name}> 의 속성 앞에 공백이 와야 합니다`);
      const attrAt = pos;
      const attrName = readName();
      skipSpace();
      if (text[pos] !== "=") fail(`<${name}> 의 속성 ${attrName} 에 = 이 없습니다`);
      pos++;
      skipSpace();
      const quote = text[pos];
      if (quote !== '"' && quote !== "'") fail(`<${name}> 의 속성 ${attrName} 값에 따옴표가 없습니다`);
      const end = text.indexOf(quote ?? '"', pos + 1);
      if (end < 0) fail(`<${name}> 의 속성 ${attrName} 값의 따옴표가 닫히지 않았습니다`);
      const raw = text.slice(pos + 1, end);
      if (raw.includes("<")) fail(`<${name}> 의 속성 ${attrName} 값에 < 가 있습니다(따옴표가 닫히지 않았을 수 있습니다)`, pos);
      if (attrs.has(attrName)) fail(`<${name}> 에 속성 ${attrName} 이 두 번 있습니다`, attrAt);
      attrs.set(attrName, { value: decode(raw, pos + 1), ...where(attrAt) });
      pos = end + 1;
    }
    const children: XmlElement[] = [];
    let body = "";
    let textLine = line;
    for (;;) {
      if (pos >= text.length) fail(`<${name}> 가 닫히지 않았습니다(</${name}> 없음)`, open);
      if (startsWith("</")) {
        const closeAt = pos;
        pos += 2;
        const closeName = readName();
        skipSpace();
        if (text[pos] !== ">") fail(`</${closeName}> 닫는 태그가 > 로 끝나지 않았습니다`);
        pos++;
        if (closeName !== name) {
          const opened = where(open);
          fail(`닫는 태그 </${closeName}> 가 여는 태그 <${name}>(${opened.line}줄)와 맞지 않습니다`, closeAt);
        }
        return { name, attrs, children, text: body, line, column, textLine };
      }
      if (startsWith("<![CDATA[")) {
        const end = text.indexOf("]]>", pos);
        if (end < 0) fail("CDATA 가 닫히지 않았습니다");
        if (body.trim() === "") textLine = where(pos).line;
        body += text.slice(pos + 9, end);
        pos = end + 3;
      } else if (startsWith("<!--")) {
        const end = text.indexOf("-->", pos);
        if (end < 0) fail("주석이 닫히지 않았습니다");
        pos = end + 3;
      } else if (startsWith("<?")) {
        const end = text.indexOf("?>", pos);
        if (end < 0) fail("처리 명령(<? ?>)이 닫히지 않았습니다");
        pos = end + 2;
      } else if (startsWith("<!")) {
        fail("요소 안에 DOCTYPE·선언은 쓸 수 없습니다");
      } else if (text[pos] === "<") {
        children.push(parseElement());
      } else {
        const next = text.indexOf("<", pos);
        const end = next < 0 ? text.length : next;
        const raw = text.slice(pos, end);
        if (raw.trim() !== "" && body.trim() === "") textLine = where(pos).line;
        body += decode(raw, pos);
        pos = end;
      }
    }
  };

  try {
    skipMisc();
    if (text[pos] !== "<") fail("문서가 요소(<…>)로 시작하지 않습니다");
    const root = parseElement();
    skipMisc();
    if (pos < text.length) fail("최상위 요소 뒤에 내용이 더 있습니다");
    return { ok: true, root };
  } catch (error) {
    if (error instanceof XmlParseError) return { ok: false, error: { ...where(error.at), message: error.message } };
    throw error;
  }
}

/** 직속 자식 중 이름이 같은 것 */
export function childrenNamed(element: XmlElement, name: string): XmlElement[] {
  return element.children.filter((c) => c.name === name);
}
