/**
 * 넥사크로 검색 평가(4단계 M29): 질문 → 들어 있어야 할 조각 쌍으로 상위 k 안에 드는 비율을 잰다.
 * 세트는 JSON(`eval/retrieval/nexacro.json`) — 문서·예제 폴더는 세트 파일 기준 상대 경로.
 * 기대 조각은 (출처 끝 경로, 제목 일부)이고 여럿이면 하나라도 상위 k 안에 있으면 맞힌 것으로 본다.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { buildNexacroIndex } from "./index-store.js";
import { search, type Chunk, type SearchIndexData } from "./search.js";

const Expect = z.strictObject({ source: z.string().min(1), title: z.string().min(1) });
export const RetrievalSetSchema = z.strictObject({
  note: z.string().optional(),
  docs: z.array(z.string()).default([]),
  examples: z.array(z.string()).default([]),
  k: z.number().int().min(1).default(5),
  cases: z.array(z.strictObject({ query: z.string().min(1), expect: z.array(Expect).min(1) })).min(1),
});
export type RetrievalSet = z.infer<typeof RetrievalSetSchema>;

export interface RetrievalCaseResult {
  query: string;
  hit: boolean;
  /** 처음 맞은 순위(1부터), 없으면 undefined */
  rank?: number;
  top: string[];
}

export interface RetrievalResult {
  k: number;
  cases: RetrievalCaseResult[];
  hits: number;
  recall: number;
  /** 평균 역순위(MRR, 상위 k 밖은 0) */
  mrr: number;
}

const label = (c: Chunk): string => `${c.source} — ${c.title}`;

function matches(c: Chunk, e: z.infer<typeof Expect>): boolean {
  return (c.source === e.source || c.source.endsWith(`/${e.source}`)) && c.title.includes(e.title);
}

export function evaluateRetrieval(index: SearchIndexData, set: RetrievalSet, options: { aliases?: boolean } = {}): RetrievalResult {
  const cases = set.cases.map((c): RetrievalCaseResult => {
    const hits = search(index, c.query, { limit: set.k, ...(options.aliases === false ? { aliases: false } : {}) });
    const at = hits.findIndex((h) => c.expect.some((e) => matches(h.chunk, e)));
    return { query: c.query, hit: at >= 0, ...(at >= 0 ? { rank: at + 1 } : {}), top: hits.map((h) => label(h.chunk)) };
  });
  const hits = cases.filter((c) => c.hit).length;
  const mrr = cases.reduce((sum, c) => sum + (c.rank === undefined ? 0 : 1 / c.rank), 0) / cases.length;
  return { k: set.k, cases, hits, recall: hits / cases.length, mrr };
}

/** 세트 파일을 읽어 그 폴더들로 색인을 만들고 잰다 */
export function runRetrievalEval(setFile: string, options: { aliases?: boolean } = {}): RetrievalResult & { chunks: number } {
  const set = RetrievalSetSchema.parse(JSON.parse(readFileSync(setFile, "utf8")) as unknown);
  const base = path.dirname(path.resolve(setFile));
  const built = buildNexacroIndex({ docs: set.docs.map((d) => path.resolve(base, d)), examples: set.examples.map((d) => path.resolve(base, d)) });
  return { ...evaluateRetrieval(built.file.index, set, options), chunks: built.file.index.chunks.length };
}

export function formatRetrievalReport(result: RetrievalResult & { chunks?: number }, title: string): string {
  const lines = [
    `# ${title}`,
    "",
    `- 상위 ${result.k} 적중: ${result.hits}/${result.cases.length} (${(result.recall * 100).toFixed(0)}%) · MRR ${result.mrr.toFixed(3)}${result.chunks === undefined ? "" : ` · 조각 ${result.chunks}개`}`,
    "",
    "| 질문 | 순위 | 1위 조각 |",
    "| --- | --- | --- |",
    ...result.cases.map((c) => `| ${c.query} | ${c.rank ?? "✗"} | ${(c.top[0] ?? "-").replace(/\|/g, "\\|")} |`),
  ];
  return `${lines.join("\n")}\n`;
}
