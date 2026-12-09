/**
 * LSP 도구(4단계 M27, 확장 전용): diagnostics · find_definition · find_references, 그리고 편집 뒤 진단.
 * 코어는 언어 서버를 모른다 — 확장이 VS Code 언어 기능으로 답한다(EditorLsp, 규약 editor/lsp*).
 * 확장이 없으면(CLI·평가) 이 도구들을 싣지 않는다 — 모델이 쓸 수 없는 도구를 보지 않게.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { PathError, type ProjectFs } from "../fs/project-fs.js";
import { decodeText } from "../fs/text.js";
import type { Classification } from "../policy/grades.js";
import { fail, type AgentTool, type ToolContext, type ToolResult } from "./types.js";

export type LspSeverity = "error" | "warning" | "info" | "hint";

export interface LspDiagnostic {
  severity: LspSeverity;
  /** 1부터 */
  line: number;
  /** 1부터(UTF-16 단위) */
  column: number;
  message: string;
  source?: string | undefined;
  code?: string | undefined;
}

/** ok: 진단을 받았다 · quiet: 기다리는 동안 진단 변경이 없었다 · no_language: 언어 기능 없음 · missing: 파일 없음 */
export type LspFileStatus = "ok" | "quiet" | "no_language" | "missing";

export interface LspFileDiagnostics {
  path: string;
  status: LspFileStatus;
  languageId?: string | undefined;
  /** 편집기 탭에 열려 있는가(TypeScript 는 탭에 열린 파일만 진단한다) */
  inTab?: boolean | undefined;
  diagnostics: LspDiagnostic[];
}

export interface LspLocation {
  path: string;
  line: number;
  column: number;
  preview?: string | undefined;
}

export interface LspLocations {
  status: "ok" | "no_language" | "missing";
  locations: LspLocation[];
  /** 프로젝트 밖 위치 수(경로는 오지 않는다) */
  outside: number;
}

/** 확장이 답하는 편집기 언어 기능. 경로는 프로젝트 기준 상대 경로('/' 구분) */
export interface EditorLsp {
  diagnostics(request: { paths: string[]; waitMs: number; fresh: boolean }, signal?: AbortSignal): Promise<{ files: LspFileDiagnostics[] }>;
  definition(request: { path: string; line: number; column: number; waitMs: number }, signal?: AbortSignal): Promise<LspLocations>;
  references(request: { path: string; line: number; column: number; waitMs: number }, signal?: AbortSignal): Promise<LspLocations>;
}

const MAX_PATHS = 20;
const PREVIEW_CHARS = 160;

function pathError(error: unknown): ToolResult {
  if (error instanceof PathError) return fail(error.message);
  throw error;
}

function lspError(error: unknown): ToolResult {
  return fail(`편집기 언어 기능을 부르지 못했다: ${error instanceof Error ? error.message : String(error)}`);
}

function formatDiagnostic(d: LspDiagnostic): string {
  const origin = [d.source, d.code].filter((x) => x !== undefined && x !== "").join(" ");
  return `  ${d.line}:${d.column} [${d.severity}] ${d.message.replace(/\s*\n\s*/g, " ")}${origin === "" ? "" : ` (${origin})`}`;
}

/** 진단 결과를 모델에게 줄 글로. hint 는 뺀다(쓰지 않는 변수 흐리게 표시 같은 것) */
export function formatDiagnostics(files: readonly LspFileDiagnostics[], waitMs: number, maxItems: number): string {
  const out: string[] = [];
  let shown = 0;
  let hidden = 0;
  for (const f of files) {
    if (f.status === "missing") {
      out.push(`${f.path}: 파일이 없다`);
      continue;
    }
    if (f.status === "no_language") {
      out.push(`${f.path}: 이 파일 형식${f.languageId === undefined ? "" : `(${f.languageId})`}에는 편집기 언어 기능이 없다 — 진단을 알 수 없다`);
      continue;
    }
    const items = f.diagnostics.filter((d) => d.severity !== "hint");
    if (f.status === "quiet" && items.length === 0) {
      const tab = f.inTab === false ? ". 편집기 탭에 열려 있지 않다 — TypeScript 처럼 탭에 열린 파일만 진단하는 언어 서버도 있다" : "";
      out.push(`${f.path}: 진단을 받지 못했다(${waitMs}ms 동안 언어 서버의 진단 변경이 없었다 — 오류가 없거나, 이 형식을 보는 언어 서버가 없다${tab})`);
      continue;
    }
    const count = (s: LspSeverity): number => items.filter((d) => d.severity === s).length;
    out.push(items.length === 0 ? `${f.path}: 오류·경고 없음` : `${f.path}: 오류 ${count("error")} · 경고 ${count("warning")} · 정보 ${count("info")}`);
    const order: Record<LspSeverity, number> = { error: 0, warning: 1, info: 2, hint: 3 };
    for (const d of [...items].sort((a, b) => order[a.severity] - order[b.severity] || a.line - b.line || a.column - b.column)) {
      if (shown >= maxItems) {
        hidden++;
        continue;
      }
      out.push(formatDiagnostic(d));
      shown++;
    }
  }
  if (hidden > 0) out.push(`… 진단 ${hidden}개 생략(상한 ${maxItems})`);
  return out.join("\n");
}

/** 확장이 준 위치를 다시 거른다: 프로젝트 안·열 수 있는 경로만 경로로 보여 준다 */
export function formatLocations(fs: ProjectFs, result: LspLocations, what: string, maxItems: number): string {
  if (result.status === "missing") return "파일이 없다";
  if (result.status === "no_language") return `이 파일 형식에는 편집기 언어 기능이 없다 — ${what}를 찾을 수 없다`;
  const shown: string[] = [];
  let blocked = 0;
  let hidden = 0;
  const seen = new Set<string>();
  for (const loc of result.locations) {
    let rel: string;
    try {
      if (loc.path === "" || loc.path.includes("\\") || loc.path.split("/").includes("..")) throw new Error("경로 모양");
      rel = fs.resolve(loc.path, "read").rel;
    } catch {
      blocked++;
      continue;
    }
    const key = `${rel}:${loc.line}:${loc.column}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (shown.length >= maxItems) {
      hidden++;
      continue;
    }
    const preview = loc.preview === undefined ? "" : `  ${loc.preview.trim().slice(0, PREVIEW_CHARS)}`;
    shown.push(`${key}${preview}`);
  }
  const out = shown.length === 0 ? [`${what}를 찾지 못했다`] : [`${what} ${shown.length + hidden}곳:`, ...shown.map((l) => `  ${l}`)];
  if (hidden > 0) out.push(`  … ${hidden}곳 생략(상한 ${maxItems})`);
  const outside = result.outside + blocked;
  if (outside > 0) out.push(`프로젝트 밖이나 열 수 없는 곳 ${outside}곳(라이브러리·타입 선언 등 — 경로는 알리지 않는다)`);
  return out.join("\n");
}

/** 줄과 기호 이름에서 열을 정한다(모델은 열을 자주 틀린다) */
export function locate(fs: ProjectFs, settings: ToolContext["settings"], input: PositionArgs): { rel: string; column: number } | ToolResult {
  let file;
  try {
    file = fs.resolve(input.path, "read");
  } catch (error) {
    return pathError(error);
  }
  if (!existsSync(file.abs) || !statSync(file.abs).isFile()) return fail(`파일이 없습니다: ${file.rel}`);
  if (input.symbol === undefined) {
    if (input.column === undefined) return fail("column 또는 symbol 을 주어라");
    return { rel: file.rel, column: input.column };
  }
  if (statSync(file.abs).size > settings.files.maxFileBytes) return fail(`파일이 너무 큽니다: ${file.rel}`);
  const decoded = decodeText(readFileSync(file.abs));
  if (decoded.binary) return fail(`바이너리 파일입니다: ${file.rel}`);
  const lines = decoded.text.split(/\r?\n/);
  const text = lines[input.line - 1];
  if (text === undefined) return fail(`${file.rel} 은 ${lines.length}줄입니다(줄 ${input.line} 없음)`);
  const at = text.indexOf(input.symbol);
  if (at < 0) return fail(`${file.rel} ${input.line}번째 줄에 "${input.symbol}" 이 없다: ${text.trim().slice(0, PREVIEW_CHARS)}`);
  return { rel: file.rel, column: at + 1 };
}

const DiagnosticsInput = z.strictObject({
  paths: z
    .array(z.string())
    .min(1)
    .max(MAX_PATHS)
    .optional()
    .describe("프로젝트 기준 파일 경로들. 빼면 이번 작업에서 바꾼 파일"),
});

const PositionInput = z.strictObject({
  path: z.string().describe("프로젝트 기준 파일 경로"),
  line: z.int().min(1).describe("줄 번호(1부터)"),
  symbol: z.string().min(1).optional().describe("그 줄에 있는 이름(그 줄에서 처음 나오는 자리를 쓴다). column 보다 이것을 권한다"),
  column: z.int().min(1).optional().describe("열 번호(1부터). symbol 이 없을 때만"),
});
type PositionArgs = z.infer<typeof PositionInput>;

/** 확장이 있을 때만 만드는 도구 셋. changedFiles: 이번 작업에서 바꾼 파일(diagnostics 의 기본 대상) */
export function lspTools(lsp: EditorLsp, changedFiles: () => readonly string[]): AgentTool[] {
  const diagnostics: AgentTool<z.infer<typeof DiagnosticsInput>> = {
    name: "diagnostics",
    description:
      "편집기 언어 기능(VS Code)이 아는 파일의 오류·경고를 본다. 파일을 고친 뒤 확인하거나, 검증 명령이 없는 언어에서 쓴다. 경로를 빼면 이번 작업에서 바꾼 파일.",
    input: DiagnosticsInput,
    classify: (input): Classification => ({ grade: "read", ...(input.paths === undefined ? {} : { paths: input.paths }) }),
    run: async (input, ctx) => {
      const raw = input.paths ?? [...changedFiles()];
      if (raw.length === 0) return fail("이번 작업에서 바꾼 파일이 없다 — paths 를 주어라");
      let rels: string[];
      try {
        rels = [...new Set(raw.map((p) => ctx.fs.resolve(p, "read").rel))].slice(0, MAX_PATHS);
      } catch (error) {
        return pathError(error);
      }
      const { waitMs, maxItems } = ctx.settings.lsp;
      try {
        const result = await lsp.diagnostics({ paths: rels, waitMs, fresh: false }, ctx.signal);
        const files = rels.map((rel) => result.files.find((f) => f.path === rel) ?? { path: rel, status: "quiet" as const, diagnostics: [] });
        return { ok: true, output: formatDiagnostics(files, waitMs, maxItems) };
      } catch (error) {
        return lspError(error);
      }
    },
  };
  const position = (name: "find_definition" | "find_references", what: string, call: EditorLsp["definition"]): AgentTool<PositionArgs> => ({
    name,
    description:
      name === "find_definition"
        ? "이름의 정의 위치를 편집기 언어 기능으로 찾는다. 줄과 그 줄의 이름(symbol)을 준다."
        : "이름을 쓰는 곳(참조)을 편집기 언어 기능으로 찾는다. 줄과 그 줄의 이름(symbol)을 준다.",
    input: PositionInput,
    classify: (input): Classification => ({ grade: "read", paths: [input.path] }),
    run: async (input, ctx) => {
      const at = locate(ctx.fs, ctx.settings, input);
      if ("ok" in at) return at;
      const { waitMs, maxItems } = ctx.settings.lsp;
      try {
        const result = await call({ path: at.rel, line: input.line, column: at.column, waitMs }, ctx.signal);
        return { ok: true, output: formatLocations(ctx.fs, result, what, maxItems) };
      } catch (error) {
        return lspError(error);
      }
    },
  });
  return [
    diagnostics,
    position("find_definition", "정의", (r, s) => lsp.definition(r, s)),
    position("find_references", "참조", (r, s) => lsp.references(r, s)),
  ] as AgentTool[];
}

// ---------------------------------------------------------------- 편집 뒤 진단

const errorKey = (d: LspDiagnostic): string => JSON.stringify([d.message, d.source ?? "", d.code ?? ""]);

/**
 * 편집 뒤 새로 생긴 오류: 편집 전 오류를 (메시지·출처·코드) 묶음으로 세어 빼고 남은 것.
 * 줄 번호는 편집으로 밀리므로 비교에 쓰지 않는다.
 */
export function newErrors(before: readonly LspDiagnostic[], after: readonly LspDiagnostic[]): LspDiagnostic[] {
  const left = new Map<string, number>();
  for (const d of before) if (d.severity === "error") left.set(errorKey(d), (left.get(errorKey(d)) ?? 0) + 1);
  return after.filter((d) => {
    if (d.severity !== "error") return false;
    const n = left.get(errorKey(d)) ?? 0;
    if (n > 0) {
      left.set(errorKey(d), n - 1);
      return false;
    }
    return true;
  });
}

/** 편집 전 상태. 파일이 없으면(새 파일) 빈 목록 — 기다리지 않는다 */
export async function diagnosticsBefore(lsp: EditorLsp, fs: ProjectFs, rels: readonly string[], waitMs: number, signal?: AbortSignal): Promise<Map<string, LspDiagnostic[]>> {
  const out = new Map<string, LspDiagnostic[]>();
  const existing = rels.filter((rel) => existsSync(fs.resolve(rel, "read").abs));
  for (const rel of rels) out.set(rel, []);
  if (existing.length === 0) return out;
  const result = await lsp.diagnostics({ paths: existing, waitMs, fresh: false }, signal);
  for (const f of result.files) if (out.has(f.path)) out.set(f.path, f.diagnostics);
  return out;
}

/** 편집 뒤 새 오류를 도구 결과 끝에 붙일 글. 새 오류가 없거나 진단을 받지 못하면 빈 글 */
export async function afterEditNote(
  lsp: EditorLsp,
  before: ReadonlyMap<string, LspDiagnostic[]>,
  waitMs: number,
  maxItems: number,
  signal?: AbortSignal,
): Promise<string> {
  const result = await lsp.diagnostics({ paths: [...before.keys()], waitMs, fresh: true }, signal);
  const out: string[] = [];
  let shown = 0;
  for (const f of result.files) {
    const old = before.get(f.path);
    // quiet 도 본다: 기다리는 동안 변경이 없었으면 지금 진단이 편집 전과 같거나 이미 새것이다(옛 진단이면 새 오류가 0개로 나온다)
    if (old === undefined || f.status === "missing" || f.status === "no_language") continue;
    const fresh = newErrors(old, f.diagnostics);
    if (fresh.length === 0) continue;
    const kept = old.filter((d) => d.severity === "error").length;
    out.push(`${f.path} 에 새 오류 ${fresh.length}개${kept > 0 ? `(원래 있던 오류 ${kept}개는 뺐다)` : ""}:`);
    for (const d of fresh.sort((a, b) => a.line - b.line)) {
      if (shown++ >= maxItems) break;
      out.push(formatDiagnostic(d));
    }
  }
  return out.length === 0 ? "" : `\n\n[편집 뒤 진단 — 편집기 언어 기능]\n${out.join("\n")}`;
}
