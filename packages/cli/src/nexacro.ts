/**
 * codeagent nexacro (4단계 M28·M29)
 * - lint <파일·폴더…>: 넥사크로 화면(.xfdl)을 결정론적으로 검사한다. 폴더면 그 아래 .xfdl 을 모두.
 *   종료 코드: 0 오류 없음(경고만 있어도 0), 1 오류 있음, 2 잘못된 사용. 색인 만들기가 뽑은 컴포넌트 목록이 있으면 이름 규칙도.
 * - index --docs <폴더> [--examples <폴더>]: 사용자가 가진 문서·예제 폴더로 검색 색인·컴포넌트 목록을 만든다.
 *   사용자 데이터 폴더(<데이터 폴더>\nexacro)에만 쓴다 — 프로젝트 안에 쓰지 않고 문서 원문을 복사하지 않는다.
 * - search "<질의>" [--kind doc|example] [--limit N]: 색인에서 찾는다(도구 search_nexacro_docs 와 같은 검색).
 * - eval <세트.json> [--out <md>] [--no-aliases]: 검색 평가 — 세트의 폴더로 색인을 따로 만들어(저장하지 않는다) 상위 k 적중률을 잰다.
 */
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  agentDirs,
  buildNexacroIndex,
  decodeText,
  formatNexacroDiagnostic,
  formatRetrievalReport,
  lintXfdl,
  loadNexacroCatalog,
  loadNexacroIndex,
  nexacroIndexStaleness,
  runRetrievalEval,
  saveNexacroIndex,
  search,
  type ChunkKind,
} from "@codeagent/core";
import type { CliIo } from "./io.js";

export const NEXACRO_USAGE = [
  "사용법:",
  "  codeagent nexacro lint <.xfdl 파일 또는 폴더…>",
  "  codeagent nexacro index --docs <문서 폴더> [--docs <폴더>…] [--examples <예제 폴더>…]",
  "      문서(md·txt·html)와 우수 화면 예제(xfdl·xjs)로 검색 색인·컴포넌트 목록을 사용자 데이터 폴더에 만든다",
  '  codeagent nexacro search "<질의>" [--kind doc|example] [--limit N]',
  "  codeagent nexacro eval <검색 평가 세트.json> [--out <보고서.md>] [--no-aliases]   상위 k 적중률(색인은 저장하지 않는다)",
].join("\n");

const SKIP_DIRS = new Set(["node_modules", ".git", ".svn"]);

function collect(target: string, out: string[]): void {
  const stat = statSync(target);
  if (stat.isFile()) {
    out.push(target);
    return;
  }
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(full, out);
    } else if (entry.name.toLowerCase().endsWith(".xfdl")) out.push(full);
  }
}

function lintCommand(targets: readonly string[], io: CliIo): number {
  if (targets.length === 0) {
    io.err(NEXACRO_USAGE);
    return 2;
  }
  const files: string[] = [];
  for (const t of targets) {
    if (!existsSync(t)) {
      io.err(`없는 경로: ${t}`);
      return 2;
    }
    collect(path.resolve(t), files);
  }
  const catalog = loadNexacroCatalog(agentDirs().dataDir);
  let errors = 0;
  let warnings = 0;
  for (const file of files) {
    const decoded = decodeText(readFileSync(file));
    const shown = path.relative(process.cwd(), file) || file;
    if (decoded.binary) {
      io.out(`${shown}: 바이너리 파일이라 건너뜀`);
      continue;
    }
    const result = lintXfdl(decoded.text, catalog === undefined ? {} : { catalog });
    for (const d of result.diagnostics) {
      if (d.severity === "error") errors++;
      else warnings++;
      io.out(formatNexacroDiagnostic(shown.split(path.sep).join("/"), d));
    }
  }
  io.out(`xfdl ${files.length}개 · 오류 ${errors} · 경고 ${warnings}`);
  return errors > 0 ? 1 : 0;
}

/** --이름 값 쌍을 모은다(같은 이름 여러 번 가능). 모르는 옵션·값 없음은 오류 글 */
function options(args: readonly string[], names: readonly string[]): { values: Map<string, string[]>; rest: string[]; error?: string } {
  const values = new Map<string, string[]>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    const name = a.slice(2);
    const value = args[i + 1];
    if (!names.includes(name)) return { values, rest, error: `모르는 옵션: ${a}` };
    if (value === undefined || value.startsWith("--")) return { values, rest, error: `${a} 에 값이 없습니다` };
    values.set(name, [...(values.get(name) ?? []), value]);
    i++;
  }
  return { values, rest };
}

function indexCommand(args: readonly string[], io: CliIo): number {
  const o = options(args, ["docs", "examples"]);
  const docs = o.values.get("docs") ?? [];
  const examples = o.values.get("examples") ?? [];
  if (o.error !== undefined || o.rest.length > 0 || docs.length + examples.length === 0) {
    io.err(o.error ?? NEXACRO_USAGE);
    return 2;
  }
  let built;
  try {
    built = buildNexacroIndex({ docs, examples });
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const dir = saveNexacroIndex(agentDirs().dataDir, built);
  const chunks = built.file.index.chunks;
  const docChunks = chunks.filter((c) => c.kind === "doc").length;
  io.out(`파일 ${built.file.files.length}개 · 조각 ${chunks.length}개(문서 ${docChunks} · 예제 ${chunks.length - docChunks})`);
  io.out(`컴포넌트 목록 ${built.catalog.size}개${built.catalog.size === 0 ? " — 문서에서 컴포넌트·속성 절을 찾지 못해 이름 검사(규칙 6)는 꺼진 채다" : ""}`);
  if (built.skipped.length > 0) io.out(`건너뜀: ${built.skipped.join(", ")}`);
  io.out(`저장: ${dir}`);
  return 0;
}

function searchCommand(args: readonly string[], io: CliIo): number {
  const o = options(args, ["kind", "limit"]);
  const kind = o.values.get("kind")?.[0];
  const limit = Number(o.values.get("limit")?.[0] ?? "5");
  const query = o.rest.join(" ").trim();
  if (o.error !== undefined || query === "" || (kind !== undefined && kind !== "doc" && kind !== "example") || !Number.isInteger(limit) || limit < 1) {
    io.err(o.error ?? NEXACRO_USAGE);
    return 2;
  }
  const index = loadNexacroIndex(agentDirs().dataDir);
  if (index === undefined) {
    io.err("넥사크로 색인이 없습니다 — codeagent nexacro index --docs <폴더> 로 만든다");
    return 1;
  }
  const stale = nexacroIndexStaleness(index);
  if (stale !== undefined) io.out(`(${stale})`);
  const hits = search(index.index, query, { limit, ...(kind === undefined ? {} : { kind: kind as ChunkKind }) });
  if (hits.length === 0) io.out("찾은 조각이 없습니다");
  hits.forEach((h, i) => io.out(`${i + 1}. [${h.score.toFixed(2)}] ${h.chunk.kind === "doc" ? "문서" : "예제"} ${h.chunk.source}:${h.chunk.line} — ${h.chunk.title}`));
  return 0;
}

function evalCommand(args: readonly string[], io: CliIo): number {
  const noAliases = args.includes("--no-aliases");
  const o = options(args.filter((a) => a !== "--no-aliases"), ["out"]);
  const setFile = o.rest[0];
  if (o.error !== undefined || setFile === undefined || o.rest.length > 1) {
    io.err(o.error ?? NEXACRO_USAGE);
    return 2;
  }
  let result;
  try {
    result = runRetrievalEval(setFile, noAliases ? { aliases: false } : {});
  } catch (error) {
    io.err(`검색 평가 세트를 읽지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    return 2;
  }
  const report = formatRetrievalReport(result, `넥사크로 검색 평가 — ${path.basename(setFile)}${noAliases ? " (별칭 없음)" : ""}`);
  io.out(report.trimEnd());
  const out = o.values.get("out")?.[0];
  if (out !== undefined) writeFileSync(out, report, "utf8");
  return 0;
}

export function nexacroCommand(args: readonly string[], io: CliIo): number {
  const [sub, ...rest] = args;
  if (sub === "lint") return lintCommand(rest, io);
  if (sub === "index") return indexCommand(rest, io);
  if (sub === "search") return searchCommand(rest, io);
  if (sub === "eval") return evalCommand(rest, io);
  io.err(NEXACRO_USAGE);
  return 2;
}
