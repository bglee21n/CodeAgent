/**
 * AGENTS.md 규칙 자동 업데이트(4단계 M30, PRD 7.5) — 순수 함수.
 *
 * 원천은 사용자가 직접 입력한 지시문뿐이다. 이 파일의 함수는 지시문 글만 받는다 — 파일 내용·도구 출력·모델 출력이
 * 후보의 원천이 되지 않게 구조로 막는다(모델은 지시문 문장을 규칙 문장으로 다듬을 뿐, 문장 번호로 원문을 가리킨다).
 * ① 결정론적 거르기: 지속 규칙 표현(설정 agentsMd.ruleTriggers)이 든 문장만 후보. 없으면 모델을 부르지 않는다.
 * ② 모델: 그 문장만 보내 규칙 문장·범위·절·충돌을 JSON 으로 받는다(검사·1회 재시도는 propose.ts).
 * ③ 중복은 정규화(공백·문장부호·대소문자) 뒤 같은 줄이 있으면 버린다. 충돌·상한 초과는 자동 반영에서 뺀다.
 */
import { z } from "zod";
import { AGENTS_MD, splitSections } from "../project/agents-md.js";

/** 지시문을 문장으로 나눈다: 줄, 그리고 . ! ? 뒤 공백 */
export function splitSentences(text: string): string[] {
  return text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^\s*(?:[-*]|\d+[.)])\s+/, ""))
    .flatMap((line) => line.split(/(?<=[.!?。])\s+/))
    .map((s) => s.trim())
    .filter((s) => s !== "");
}

/** 지속 규칙 표현이 든 문장만(표현 비교는 공백을 무시한다 — "하지마"·"하지 마") */
export function ruleSentences(instruction: string, triggers: readonly string[]): string[] {
  const squash = (s: string): string => s.replace(/\s+/g, "");
  const keys = triggers.map(squash).filter((t) => t !== "");
  return splitSentences(instruction).filter((s) => keys.some((t) => squash(s).includes(t)));
}

/** 중복 판정용 정규화: 목록 기호·공백·문장부호를 빼고 소문자 */
export function normalizeRule(text: string): string {
  return text
    .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s.,!?;:'"`()[\]{}~·…。、]/g, "");
}

/** 파일에 같은 규칙 줄이 이미 있는가(어느 절이든) */
export function hasRule(text: string, rule: string): boolean {
  const key = normalizeRule(rule);
  if (key === "") return true;
  return text.split("\n").some((line) => normalizeRule(line) === key);
}

/** AGENTS.md 경로(폴더 기준 상대 경로, 루트는 "") */
export function agentsMdFile(dir: string): string {
  return dir === "" ? AGENTS_MD : `${dir}/${AGENTS_MD}`;
}

/**
 * 규칙 한 줄을 절 끝에 더한 새 글. 절이 없으면 파일 끝에 새 절, 파일이 없으면(undefined) 그 절만.
 * 추가만 한다 — 다른 줄은 한 글자도 바꾸지 않는다(자동 반영 옵션이 기대는 성질).
 */
export function addRule(text: string | undefined, heading: string, rule: string): string {
  const line = `- ${rule.trim()}`;
  if (text === undefined || text.trim() === "") return `## ${heading}\n\n${line}\n`;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/);
  let inFence = false;
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i] ?? "";
    if (/^\s*(```|~~~)/.test(l)) inFence = !inFence;
    if (inFence) continue;
    const h = /^##(?!#)\s*(.*?)\s*#*\s*$/.exec(l);
    if (h === null) continue;
    if (start >= 0) {
      end = i;
      break;
    }
    if ((h[1] ?? "").trim() === heading.trim()) start = i;
  }
  if (start < 0) {
    const body = text.replace(/\s+$/, "");
    return `${body}${eol}${eol}## ${heading}${eol}${eol}${line}${eol}`;
  }
  // 절의 마지막 내용 줄 바로 뒤(절 끝 빈 줄들 앞)
  let at = end;
  while (at > start + 1 && (lines[at - 1] ?? "").trim() === "") at--;
  const out = [...lines.slice(0, at), line, ...lines.slice(at)];
  const joined = out.join(eol);
  return text.endsWith("\n") || at < lines.length ? joined : `${joined}${eol}`;
}

/** 파일의 ## 제목 목록 */
export function headingsOf(text: string | undefined): string[] {
  return text === undefined ? [] : splitSections(text).sections.map((s) => s.heading);
}

// ---------------------------------------------------------------- 모델 출력

export const RuleOutputSchema = z.object({
  rules: z.array(
    z.object({
      sentence: z.number().int(),
      rule: z.string(),
      scope: z.string(),
      heading: z.string(),
      conflict: z.string().optional(),
    }),
  ),
});
export type RuleOutput = z.infer<typeof RuleOutputSchema>;

export interface RuleTarget {
  /** 서브 프로젝트 폴더(루트는 "") */
  dir: string;
  languages: string[];
  /** 지금 파일 내용(없으면 undefined) */
  text?: string;
}

export interface RuleCandidate {
  id: string;
  /** 원문 지시문 문장 */
  sentence: string;
  /** 넣을 규칙 문장(목록 기호 없이) */
  rule: string;
  /** 대상 파일(프로젝트 기준) */
  file: string;
  heading: string;
  /** 파일에 없는 새 절 */
  newHeading: boolean;
  /** 파일이 없어 새로 만든다 */
  newFile: boolean;
  /** 모델이 "공통"이라 했다 — 루트로 옮길지는 사용자가 고른다 */
  common: boolean;
  /** 같은 절의 기존 규칙과 충돌(그 줄) — 자동 반영에서 빠진다 */
  conflict?: string;
  /** 더하면 파일 상한(프로필 agentsMdFileChars)을 넘는다 — 자동 반영에서 빠지고 병합·요약을 권한다 */
  overLimit?: boolean;
}

const MAX_RULE = 200;
const MAX_HEADING = 40;

/** 모델 출력 검사. 문제가 있으면 오류 글(재시도 때 모델에 그대로 보낸다) */
export function checkRuleOutput(out: RuleOutput, sentences: readonly string[], targets: readonly RuleTarget[]): string[] {
  const errors: string[] = [];
  const scopes = new Set(["common", ".", ...targets.map((t) => t.dir).filter((d) => d !== "")]);
  out.rules.forEach((r, i) => {
    const at = `rules[${i}]`;
    if (r.sentence < 1 || r.sentence > sentences.length) errors.push(`${at}.sentence 는 1~${sentences.length} 중 하나`);
    if (r.rule.trim() === "" || r.rule.length > MAX_RULE || r.rule.includes("\n")) errors.push(`${at}.rule 은 한 줄 ${MAX_RULE}자 이하`);
    if (!scopes.has(r.scope)) errors.push(`${at}.scope 는 ${[...scopes].join(", ")} 중 하나`);
    if (r.heading.trim() === "" || r.heading.length > MAX_HEADING || /[#\n]/.test(r.heading)) errors.push(`${at}.heading 은 # 없는 ${MAX_HEADING}자 이하 제목`);
  });
  return errors;
}

/**
 * 검사를 지난 모델 출력 → 후보. 범위 "common" 은 기본으로 지시문이 다룬 서브 프로젝트(하나뿐이면 그것, 아니면 루트)에 두고
 * `common` 표시만 한다(루트로 옮기는 것은 사용자가 고른다 — PRD 7.5 "공통 규칙만 루트").
 * 이미 있는 규칙·같은 묶음 안 중복은 버린다.
 */
export function toCandidates(
  out: RuleOutput,
  input: { sentences: readonly string[]; targets: readonly RuleTarget[]; fileLimit: number; newId: () => string },
): RuleCandidate[] {
  const byDir = new Map(input.targets.map((t) => [t.dir, t]));
  const subs = input.targets.filter((t) => t.dir !== "");
  const commonDir = subs.length === 1 ? (subs[0]?.dir ?? "") : "";
  const seen = new Set<string>();
  const out2: RuleCandidate[] = [];
  for (const r of out.rules) {
    const sentence = input.sentences[r.sentence - 1];
    if (sentence === undefined) continue;
    const dir = r.scope === "common" ? commonDir : r.scope === "." ? "" : r.scope;
    const target = byDir.get(dir) ?? { dir, languages: [] };
    const rule = r.rule.trim().replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "");
    const key = `${dir}\u0000${normalizeRule(rule)}`;
    if (seen.has(key) || (target.text !== undefined && hasRule(target.text, rule))) continue;
    seen.add(key);
    const heading = r.heading.trim();
    const next = addRule(target.text, heading, rule);
    const conflict = r.conflict?.trim();
    out2.push({
      id: input.newId(),
      sentence,
      rule,
      file: agentsMdFile(dir),
      heading,
      newHeading: !headingsOf(target.text).some((h) => h.trim() === heading),
      newFile: target.text === undefined,
      common: r.scope === "common",
      ...(conflict === undefined || conflict === "" ? {} : { conflict }),
      ...(next.length > input.fileLimit ? { overLimit: true } : {}),
    });
  }
  return out2;
}

/** 자동 반영 대상(사용자 범위 autoApplyAdditions 가 켜졌을 때): 충돌·상한 초과·공통(루트 선택 필요)이 아닌 추가만 */
export function autoApplicable(c: RuleCandidate): boolean {
  return c.conflict === undefined && c.overLimit !== true && !c.common;
}

// ---------------------------------------------------------------- 프롬프트

const SECTION_CHARS = 1500;

export function ruleExtractionMessages(sentences: readonly string[], targets: readonly RuleTarget[]): { role: "system" | "user"; content: string }[] {
  const system = [
    "너는 사용자 지시문 문장에서 '앞으로도 계속 지켜야 할 프로젝트 규칙'을 골라 AGENTS.md 에 넣을 한 줄로 다듬는다.",
    "이번 작업 하나에만 해당하는 지시(이 버그를 고쳐라, 이 파일을 바꿔라)는 규칙이 아니다 — 넣지 않는다.",
    "JSON 객체 하나만 낸다. 다른 글은 쓰지 않는다.",
  ].join("\n");
  const files = targets.map((t) => {
    const name = agentsMdFile(t.dir);
    const scope = t.dir === "" ? "." : t.dir;
    const head = `### scope "${scope}" — ${name}${t.languages.length > 0 ? ` (${t.languages.join(", ")})` : ""}`;
    if (t.text === undefined) return `${head}\n(파일 없음)`;
    const body = t.text.length > SECTION_CHARS ? `${t.text.slice(0, SECTION_CHARS)}\n…(생략)` : t.text;
    return `${head}\n${body}`;
  });
  const user = [
    "## 지시문 문장",
    ...sentences.map((s, i) => `${i + 1}. ${s}`),
    "",
    "## AGENTS.md 파일(범위별)",
    ...files,
    "",
    "## 출력",
    '{"rules":[{"sentence":문장번호,"rule":"규칙 한 줄","scope":"범위","heading":"절 제목","conflict":""}]}',
    "- rule: 명령형 한 줄. '앞으로'·'항상' 같은 말과 이번 작업 이야기는 뺀다. 지시문에 없는 내용을 더하지 않는다.",
    `- scope: 위 범위 중 하나(${["common", ...targets.map((t) => (t.dir === "" ? "." : t.dir))].join(", ")}). 특정 언어·폴더에만 해당하면 그 범위, 프로젝트 전체에 해당하면 "common".`,
    "- heading: 그 파일에 있는 ## 절 제목 중 맞는 것. 맞는 절이 없으면 짧은 새 제목.",
    "- conflict: 그 파일의 기존 규칙과 반대되면 그 기존 줄을 그대로, 아니면 빈 글.",
    '- 규칙이 없으면 {"rules":[]}.',
  ].join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}
