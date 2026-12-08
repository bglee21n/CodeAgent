/**
 * 텍스트 파일의 인코딩·줄바꿈 감지와 보존(PRD 7.2, 1단계 구현 계획 M2).
 *
 * 판정 순서: NUL 바이트 → 바이너리 / BOM → utf8-bom·utf16 / 엄격한 UTF-8 → utf8 /
 * CP949 로 풀고 다시 묶어 원래 바이트와 같으면 → cp949 / 그 밖 → unknown(수정하지 않는다).
 * 쓸 때는 읽을 때의 인코딩·줄바꿈으로 되돌려, 바꾼 줄 말고는 바이트가 같게 한다.
 */
import iconv from "iconv-lite";

export type TextEncoding = "utf8" | "utf8-bom" | "utf16le" | "utf16be" | "cp949" | "unknown";
export type Eol = "lf" | "crlf" | "mixed" | "none";

export interface DecodedText {
  /** 줄바꿈을 \n 으로 맞춘 글(eol 이 mixed 면 원래 그대로) */
  text: string;
  encoding: TextEncoding;
  eol: Eol;
  binary: boolean;
}

const SNIFF_BYTES = 8192;

function hasNul(bytes: Buffer): boolean {
  const end = Math.min(bytes.length, SNIFF_BYTES);
  for (let i = 0; i < end; i++) if (bytes[i] === 0) return true;
  return false;
}

export function detectEol(text: string): Eol {
  let crlf = 0;
  let lf = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) {
      if (i > 0 && text.charCodeAt(i - 1) === 13) crlf++;
      else lf++;
    }
  }
  if (crlf === 0 && lf === 0) return "none";
  if (crlf > 0 && lf > 0) return "mixed";
  return crlf > 0 ? "crlf" : "lf";
}

function decodeRaw(bytes: Buffer): { raw: string; encoding: TextEncoding } {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { raw: bytes.subarray(3).toString("utf8"), encoding: "utf8-bom" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { raw: iconv.decode(bytes.subarray(2), "utf16le"), encoding: "utf16le" };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { raw: iconv.decode(bytes.subarray(2), "utf16be"), encoding: "utf16be" };
  }
  try {
    return { raw: new TextDecoder("utf-8", { fatal: true }).decode(bytes), encoding: "utf8" };
  } catch {
    // UTF-8 이 아니다
  }
  const cp949 = iconv.decode(bytes, "cp949");
  if (iconv.encode(cp949, "cp949").equals(bytes)) return { raw: cp949, encoding: "cp949" };
  return { raw: bytes.toString("latin1"), encoding: "unknown" };
}

export function decodeText(bytes: Buffer): DecodedText {
  const bom = bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));
  if (!bom && hasNul(bytes)) return { text: "", encoding: "unknown", eol: "none", binary: true };
  const { raw, encoding } = decodeRaw(bytes);
  const eol = detectEol(raw);
  return { text: eol === "crlf" ? raw.replace(/\r\n/g, "\n") : raw, encoding, eol, binary: false };
}

export function encodeText(text: string, encoding: Exclude<TextEncoding, "unknown">, eol: Eol): Buffer {
  const raw = eol === "crlf" ? text.replace(/\r?\n/g, "\r\n") : text;
  switch (encoding) {
    case "utf8":
      return Buffer.from(raw, "utf8");
    case "utf8-bom":
      return Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(raw, "utf8")]);
    case "utf16le":
      return Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode(raw, "utf16le")]);
    case "utf16be":
      return Buffer.concat([Buffer.from([0xfe, 0xff]), iconv.encode(raw, "utf16be")]);
    case "cp949":
      return iconv.encode(raw, "cp949");
  }
}

/** CP949 로 나타낼 수 없는 글자가 있으면 그 글자를 돌려준다(쓰면 ? 로 깨진다). */
export function unencodableInCp949(text: string): string | undefined {
  for (const ch of text) {
    if (ch === "?") continue;
    if (iconv.decode(iconv.encode(ch, "cp949"), "cp949") !== ch) return ch;
  }
  return undefined;
}
