/**
 * 외부(상용) 공급자로 보내기 전 비밀값 걸러내기(5단계 M33, PRD 5장·9장). 순수 함수 — 파일·네트워크를 모른다.
 *
 * 결정론적 패턴과 알려진 비밀값(보관소 토큰·등록 도구·MCP 비밀 환경변수·모델 키)의 정확 일치만 쓴다(유사도 없음).
 * 가린 자리는 `[가림:종류]` 로 바꾸고 원값을 복원하지 않는다 — 밖으로 나간 적 없는 값을 모델이 알 필요가 없다.
 * 코드를 깨지 않도록 할당 패턴은 값처럼 보이는 것만 가린다: 따옴표로 감싼 리터럴, 한 줄 전체가 `키 = 값` 인 설정 줄.
 * `password = getInput()` 같은 코드 식은 가리지 않는다(5단계 계획 v0.2).
 */
import type { ChatMessage, ToolCall } from "./types.js";

export const REDACTION_MARK = "[가림:";

export type RedactionKind = "known_secret" | "private_key" | "cloud_key" | "bearer" | "jwt" | "connection_string" | "assignment" | "config_line";

export type RedactionCounts = Partial<Record<RedactionKind, number>>;

export interface RedactedText {
  text: string;
  counts: RedactionCounts;
}

export interface RedactedMessages {
  messages: ChatMessage[];
  counts: RedactionCounts;
  total: number;
}

/** 알려진 비밀값은 이 길이 이상만(짧은 값은 흔한 낱말과 겹친다 — 작업 로그 마스킹과 같다) */
export const MIN_KNOWN_SECRET = 6;

const mark = (kind: RedactionKind): string => `${REDACTION_MARK}${kind}]`;

/** 비밀값을 담는 키 이름 — 키가 이 낱말로 **끝나야** 한다(passwordHash·tokenizer 는 아니다) */
const SECRET_KEY = String.raw`[A-Za-z0-9_.\-]*?(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|(?:private|secret|signing|encryption|master)[_-]?key|credentials?)`;

interface Rule {
  kind: RedactionKind;
  pattern: RegExp;
  /** 가릴 부분(없으면 일치 전체) — 일치에서 값만 바꾼다 */
  replace?: (match: string, ...groups: string[]) => string | undefined;
}

const RULES: readonly Rule[] = [
  { kind: "private_key", pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g },
  {
    kind: "cloud_key",
    pattern: /\b(?:AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|xox[abprs]-[A-Za-z0-9-]{10,}|glpat-[A-Za-z0-9_-]{20,})\b/g,
  },
  { kind: "jwt", pattern: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  {
    kind: "bearer",
    pattern: /\b(Bearer|Basic)(\s+)([A-Za-z0-9._~+/-]{16,}=*)/g,
    replace: (_m, scheme = "", space = "") => `${scheme}${space}${mark("bearer")}`,
  },
  {
    // scheme://user:password@host — 비밀번호 부분만
    kind: "connection_string",
    pattern: /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@"'`]+:)([^\s@"'`]+)(@)/gi,
    replace: (_m, head = "", value = "", at = "") => (value.startsWith(REDACTION_MARK) ? undefined : `${head}${mark("connection_string")}${at}`),
  },
  {
    // ADO·JDBC 형식: Password=값; (세미콜론으로 끝나는 연결 문자열 항목)
    kind: "connection_string",
    pattern: /\b((?:password|pwd)=)([^;"'\s()]+)(?=;)/gi,
    replace: (_m, head = "", value = "") => (value.startsWith(REDACTION_MARK) ? undefined : `${head}${mark("connection_string")}`),
  },
  {
    // 코드·설정의 따옴표 리터럴: password = "값", "apiKey": "값", token: '값'
    kind: "assignment",
    pattern: new RegExp(String.raw`(\b${SECRET_KEY}["']?\s*(?::=|=>|[:=])\s*)(["'\x60])([^"'\x60\s]{4,})\2`, "gi"),
    replace: (_m, head = "", quote = "", value = "") => (value.startsWith(REDACTION_MARK) || value.includes("${") || value.includes("{{") ? undefined : `${head}${quote}${mark("assignment")}${quote}`),
  },
  {
    // 한 줄 전체가 설정 줄: .env(API_TOKEN=값), properties(db.password=값), yaml(password: 값)
    // 값이 식별자 하나뿐이면(token = cache) 코드일 수 있어 대문자 환경변수 키일 때만 가린다
    kind: "config_line",
    // 줄 앞에 read_file 의 줄 번호(`12\t`)·search_text 의 위치(`a.env:3: `)가 붙어 있어도 본다
    pattern: new RegExp(String.raw`^((?:\d+\t|[^\s:]+:\d+: )?[ \t]*(?:export[ \t]+)?(${SECRET_KEY})([ \t]*[:=][ \t]*))([^\s"'\x60(){}$;,#]{4,})([ \t\r]*)$`, "gim"),
    replace: (_m, head = "", key = "", sep = "", value = "", tail = "") => {
      if (value.startsWith(REDACTION_MARK)) return undefined;
      // 식별자 하나뿐인 값에 공백 둔 = 이면 코드(token = cache)일 수 있다 — 대문자 환경변수 키일 때만 가린다
      const identifier = /^[A-Za-z_][A-Za-z0-9_.]*$/.test(value);
      const codeLike = /\s=|=\s/.test(sep);
      if (identifier && codeLike && !/^[A-Z][A-Z0-9_]*$/.test(key)) return undefined;
      return `${head}${mark("config_line")}${tail}`;
    },
  },
];

function bump(counts: RedactionCounts, kind: RedactionKind, by = 1): void {
  counts[kind] = (counts[kind] ?? 0) + by;
}

/** 글 하나를 거른다. known: 정확히 일치하면 가릴 값(길이 MIN_KNOWN_SECRET 이상만) */
export function redactText(text: string, known: readonly string[] = []): RedactedText {
  const counts: RedactionCounts = {};
  let out = text;
  // 긴 값부터(한 값이 다른 값을 품을 때 긴 쪽이 먼저)
  const values = [...new Set(known.filter((v) => v.length >= MIN_KNOWN_SECRET))].sort((a, b) => b.length - a.length);
  for (const value of values) {
    const parts = out.split(value);
    if (parts.length > 1) {
      bump(counts, "known_secret", parts.length - 1);
      out = parts.join(mark("known_secret"));
    }
  }
  for (const rule of RULES) {
    out = out.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      if (rule.replace === undefined) {
        bump(counts, rule.kind);
        return mark(rule.kind);
      }
      const groups = rest.filter((g): g is string => typeof g === "string");
      const replaced = rule.replace(match, ...groups);
      if (replaced === undefined) return match;
      bump(counts, rule.kind);
      return replaced;
    });
  }
  return { text: out, counts };
}

function merge(into: RedactionCounts, from: RedactionCounts): void {
  for (const [kind, n] of Object.entries(from) as Array<[RedactionKind, number]>) bump(into, kind, n);
}

/** 메시지 전체(시스템 프롬프트·AGENTS.md·도구 결과·사용자 지시·이전 도구 호출 인자)를 거른다. 입력은 바꾸지 않는다 */
export function redactMessages(messages: readonly ChatMessage[], known: readonly string[] = []): RedactedMessages {
  const counts: RedactionCounts = {};
  const text = (value: string): string => {
    const r = redactText(value, known);
    merge(counts, r.counts);
    return r.text;
  };
  const out = messages.map((m): ChatMessage => {
    switch (m.role) {
      case "assistant": {
        const calls = m.toolCalls?.map((c): ToolCall => ({ ...c, arguments: text(c.arguments) }));
        return {
          role: "assistant",
          content: text(m.content),
          ...(calls === undefined ? {} : { toolCalls: calls }),
          ...(m.reasoning === undefined ? {} : { reasoning: text(m.reasoning) }),
          // 공급자가 낸 추론 블록은 서명이 있어 바꾸면 거부된다 — 그 공급자에서 온 것이라 그대로 돌려준다
          ...(m.reasoningBlocks === undefined ? {} : { reasoningBlocks: m.reasoningBlocks }),
        };
      }
      case "tool":
        return { ...m, content: text(m.content) };
      default:
        return { ...m, content: text(m.content) };
    }
  });
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  return { messages: out, counts, total };
}

/** 도구 호출 인자에 가림 표시가 있는지 — 모델이 가린 값을 그대로 쓰려는 것이다 */
export function containsRedactionMark(value: unknown): boolean {
  return JSON.stringify(value ?? null).includes(REDACTION_MARK);
}
