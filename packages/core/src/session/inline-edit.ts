/**
 * 인라인 편집(UI 채팅 3단계, Ctrl+I): 편집기에서 고른 줄 + 지시 → 모델 한 번 → 바꿀 줄.
 * 도구·작업 루프 없이 고른 줄만 바꾼다. 내용은 확장이 편집기 버퍼(저장 전 포함)에서 보내고,
 * 코어는 경로를 read_file 규칙(.agentignore·프로젝트 밖)으로 다시 걸러 모델에 보낼지 정한다.
 */
import type { ChatMessage } from "../model/types.js";

export interface InlineEditRequest {
  /** 프로젝트 기준 상대 경로 */
  path: string;
  /** 1부터, 포함 */
  startLine: number;
  endLine: number;
  /** 고른 줄(그대로) */
  selected: string;
  /** 고른 줄 앞·뒤 몇 줄(맥락, 바꾸지 않는다) */
  before: string;
  after: string;
  instruction: string;
  /** 편집기 언어 ID(코드 울타리 이름) */
  languageId?: string;
}

/** 한 번에 보낼 수 있는 고른 줄의 최대 글자 수 */
export const INLINE_EDIT_MAX_CHARS = 40_000;
/** 앞·뒤 맥락 줄 수(확장이 자른다) */
export const INLINE_EDIT_CONTEXT_LINES = 40;

function fence(text: string): string {
  let n = 3;
  for (const m of text.matchAll(/`{3,}/g)) n = Math.max(n, m[0].length + 1);
  return "`".repeat(n);
}

export function inlineEditMessages(req: InlineEditRequest): ChatMessage[] {
  const lang = req.languageId ?? "";
  const block = (label: string, text: string): string => {
    const f = fence(text);
    return `${label}\n${f}${lang}\n${text}\n${f}`;
  };
  const system = [
    "너는 코드 편집기의 인라인 편집기다. 사용자가 고른 줄만 지시대로 고쳐 쓴다.",
    "규칙:",
    "- 고친 뒤의 '고른 줄' 전체만 코드 블록 하나로 답한다. 설명·인사·앞뒤 맥락 줄은 쓰지 않는다.",
    "- 들여쓰기·줄 끝·문자열 따옴표 등 원래 형식을 지킨다. 지시와 상관없는 부분은 바꾸지 않는다.",
    "- 지시를 따를 수 없으면 원래 줄을 그대로 돌려준다.",
  ].join("\n");
  const parts = [
    `파일: ${req.path} (${req.startLine}–${req.endLine}줄)`,
    req.before === "" ? "" : block("앞 맥락(바꾸지 않음):", req.before),
    block("고른 줄(이것을 고쳐 쓴다):", req.selected),
    req.after === "" ? "" : block("뒤 맥락(바꾸지 않음):", req.after),
    `지시: ${req.instruction}`,
  ].filter((p) => p !== "");
  return [
    { role: "system", content: system },
    { role: "user", content: parts.join("\n\n") },
  ];
}

/**
 * 모델 답에서 바꿀 줄을 꺼낸다. 코드 블록이 있으면 가장 긴 블록, 없으면 답 전체.
 * 원래 고른 줄의 끝 줄바꿈 여부를 따른다.
 */
export function extractReplacement(content: string, selected: string): string {
  const text = content.replace(/\r\n/g, "\n");
  const blocks: string[] = [];
  const re = /^(`{3,}|~{3,})[^\n]*\n([\s\S]*?)\n\1[ \t]*$/gm;
  for (const m of text.matchAll(re)) blocks.push(m[2] ?? "");
  let body = blocks.length > 0 ? blocks.reduce((a, b) => (b.length > a.length ? b : a)) : text.trim();
  // 열리기만 한 울타리(답이 잘렸다)
  if (blocks.length === 0) {
    const open = /^(`{3,}|~{3,})[^\n]*\n/.exec(body);
    if (open !== null) body = body.slice(open[0].length);
  }
  const eol = selected.includes("\r\n") ? "\r\n" : "\n";
  if (eol === "\r\n") body = body.replace(/\n/g, "\r\n");
  const trailing = selected.endsWith("\n");
  body = body.replace(/(\r?\n)+$/, "");
  return trailing ? body + eol : body;
}
