/**
 * 넥사크로 도구(4단계 M28): nexacro_lint(path) — 모델이 편집 전·후에 부르는 결정론적 린트(등급 read).
 * 넥사크로 서브 프로젝트가 있을 때만 싣는다. 검증 단계의 검사기와 달리 원래 있던 진단도 모두 보여 준다.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { PathError } from "../fs/project-fs.js";
import { decodeText } from "../fs/text.js";
import { nexacroIndexStaleness, type NexacroIndexFile } from "../nexacro/index-store.js";
import { formatNexacroDiagnostic, lintXfdl, type ComponentCatalog } from "../nexacro/lint.js";
import { listPatterns, readPattern } from "../nexacro/patterns.js";
import { search } from "../nexacro/search.js";
import type { Classification } from "../policy/grades.js";
import { fail, type AgentTool, type ToolContext, type ToolResult } from "./types.js";

const LintInput = z.strictObject({ path: z.string().describe("프로젝트 기준 .xfdl 경로") });

/** 컴포넌트·속성 목록(색인 만들기가 뽑는다)이 있으면 이름 규칙도 돈다 */
export function nexacroLintToolWith(catalog: ComponentCatalog | undefined): AgentTool<z.infer<typeof LintInput>> {
  return {
  ...nexacroLintBase,
  run: (input, ctx) => runLint(input, ctx, catalog),
  };
}

const nexacroLintBase = {
  name: "nexacro_lint",
  description: "넥사크로 화면(.xfdl)을 검사한다: XML 형식, id 중복, 바인딩 Dataset·열, 이벤트 함수. 고친 뒤 확인하거나 고치기 전에 문제를 찾을 때 쓴다.",
  input: LintInput,
  classify: (input: z.infer<typeof LintInput>): Classification => ({ grade: "read", paths: [input.path] }),
};

function runLint(input: z.infer<typeof LintInput>, ctx: ToolContext, catalog: ComponentCatalog | undefined): Promise<ToolResult> {
    let file;
    try {
      file = ctx.fs.resolve(input.path, "read");
    } catch (error) {
      if (error instanceof PathError) return Promise.resolve(fail(error.message));
      throw error;
    }
    if (!file.rel.toLowerCase().endsWith(".xfdl")) return Promise.resolve(fail(`xfdl 파일이 아니다: ${file.rel}`));
    if (!existsSync(file.abs) || !statSync(file.abs).isFile()) return Promise.resolve(fail(`파일이 없습니다: ${file.rel}`));
    if (statSync(file.abs).size > ctx.settings.files.maxFileBytes) return Promise.resolve(fail(`파일이 너무 큽니다: ${file.rel}`));
    const decoded = decodeText(readFileSync(file.abs));
    if (decoded.binary) return Promise.resolve(fail(`바이너리 파일입니다: ${file.rel}`));
    const result = lintXfdl(decoded.text, catalog === undefined ? {} : { catalog });
    const errors = result.diagnostics.filter((d) => d.severity === "error").length;
    const head = result.diagnostics.length === 0 ? `${file.rel}: 문제 없음` : `${file.rel}: 오류 ${errors} · 경고 ${result.diagnostics.length - errors}`;
    const output = [head, ...result.diagnostics.map((d) => formatNexacroDiagnostic(file.rel, d)), ...result.notes.map((n) => `(${n})`)].join("\n");
    return Promise.resolve({ ok: true, output });
}

export const nexacroLintTool: AgentTool<z.infer<typeof LintInput>> = nexacroLintToolWith(undefined);

// ---------------------------------------------------------------- 문서 검색·패턴(M29)

const SEARCH_LIMIT = 5;
const HIT_CHARS = 900;
const SearchInput = z.strictObject({
  query: z.string().min(1).describe("찾을 것. API 이름(Dataset.addColumn, binddataset)과 한국어 설명을 함께 쓰면 잘 찾는다"),
  kind: z.enum(["doc", "example"]).optional().describe("doc: API 문서만, example: 우수 화면 예제만"),
});

/** 색인이 있을 때만 만든다. 낡음 확인(출처 파일 해시)은 처음 부를 때 한 번 */
export function searchNexacroDocsTool(index: NexacroIndexFile): AgentTool<z.infer<typeof SearchInput>> {
  let stale: string | undefined | null = null;
  return {
    name: "search_nexacro_docs",
    description: "넥사크로17 API 문서와 우수 화면 예제를 검색한다. 넥사크로 API·속성·화면 구성을 쓰기 전에 먼저 찾아 본다.",
    input: SearchInput,
    classify: (): Classification => ({ grade: "read" }),
    run: (input) => {
      if (stale === null) stale = nexacroIndexStaleness(index);
      const hits = search(index.index, input.query, { limit: SEARCH_LIMIT, ...(input.kind === undefined ? {} : { kind: input.kind }) });
      const head = stale === undefined ? [] : [`(${stale})`];
      if (hits.length === 0) {
        return Promise.resolve({ ok: true, output: [...head, "찾은 조각이 없다 — 다른 낱말(API 이름·영문 속성 이름)로 다시 찾아 본다"].join("\n") });
      }
      const body = hits.map((h, i) => {
        const text = h.chunk.text.length > HIT_CHARS ? `${h.chunk.text.slice(0, HIT_CHARS)}\n…` : h.chunk.text;
        return `[${i + 1}] ${h.chunk.kind === "doc" ? "문서" : "예제"} ${h.chunk.source}:${h.chunk.line} — ${h.chunk.title}\n${text}`;
      });
      return Promise.resolve({ ok: true, output: [...head, ...body].join("\n\n") });
    },
  };
}

// ---------------------------------------------------------------- 작업 전 참조 자료(M31 뒤)

/** 작업 전에 지시문으로 찾아 싣는 조각 수(조각당 HIT_CHARS) */
export const REFERENCE_LIMIT = 3;

/**
 * 넥사크로 작업이면 지시문 자체를 질의로 색인을 찾아 참조 자료로 싣는다(PRD 8장 "매번 참조시킨다").
 * 측정(M31): 도구만 주고 프롬프트로 권하면 4B 모델이 search_nexacro_docs 를 한 번도 부르지 않았다.
 * 넥사크로 서브 프로젝트만 있거나, 지시문이 넥사크로 파일·서브 프로젝트를 말할 때만 — 다른 언어 작업에 잡음을 싣지 않는다.
 */
export function wantsNexacroReference(goal: string, subprojects: readonly { path: string; languages: readonly string[] }[]): boolean {
  const nexacro = subprojects.filter((sp) => sp.languages.includes("nexacro"));
  if (nexacro.length === 0) return false;
  if (subprojects.every((sp) => sp.languages.includes("nexacro"))) return true;
  const text = goal.toLowerCase();
  if (/\.(xfdl|xjs|xprj)\b|넥사크로|nexacro/.test(text)) return true;
  return nexacro.some((sp) => sp.path !== "" && text.includes(sp.path.toLowerCase()));
}

export interface NexacroReference {
  /** 시스템 메시지로 싣는 글 */
  text: string;
  /** 실은 조각 제목(알림용) */
  titles: string[];
}

export function nexacroReference(index: NexacroIndexFile, goal: string, limit = REFERENCE_LIMIT): NexacroReference | undefined {
  const hits = search(index.index, goal, { limit });
  if (hits.length === 0) return undefined;
  const stale = nexacroIndexStaleness(index);
  const body = hits.map((h, i) => {
    const text = h.chunk.text.length > HIT_CHARS ? `${h.chunk.text.slice(0, HIT_CHARS)}\n…` : h.chunk.text;
    return `[${i + 1}] ${h.chunk.kind === "doc" ? "문서" : "예제"} ${h.chunk.source}:${h.chunk.line} — ${h.chunk.title}\n${text}`;
  });
  return {
    text: [
      "# 넥사크로 참조 자료",
      "지시문으로 넥사크로 문서·우수 화면 예제 색인을 미리 찾은 결과다. 넥사크로 API·속성·호출 형식은 짐작하지 말고 이것을 따르라. 필요한 것이 없으면 search_nexacro_docs 로 다른 낱말(API 이름)을 찾아라.",
      ...(stale === undefined ? [] : [`(${stale})`]),
      "",
      body.join("\n\n"),
    ].join("\n"),
    titles: hits.map((h) => h.chunk.title),
  };
}

const PatternInput = z.strictObject({
  name: z.string().optional().describe("패턴 이름. 빼면 목록"),
});

export function nexacroPatternTool(patternsDir: string | undefined): AgentTool<z.infer<typeof PatternInput>> {
  const list = (): string =>
    listPatterns(patternsDir)
      .map((p) => `- ${p.name}: ${p.title}${p.source === "user" ? " (사용자)" : ""}`)
      .join("\n");
  return {
    name: "nexacro_pattern",
    description: "자주 쓰는 넥사크로 코드 패턴(서버 호출·Dataset 처리·Grid 바인딩 등)을 꺼낸다. 이름을 빼면 목록.",
    input: PatternInput,
    classify: (): Classification => ({ grade: "read" }),
    run: (input) => {
      if (input.name === undefined) return Promise.resolve({ ok: true, output: `패턴 목록:\n${list()}` });
      const body = readPattern(input.name, patternsDir);
      if (body === undefined) return Promise.resolve(fail(`없는 패턴: ${input.name}\n${list()}`));
      return Promise.resolve({ ok: true, output: body });
    },
  };
}
