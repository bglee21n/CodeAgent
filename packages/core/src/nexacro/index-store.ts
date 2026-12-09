/**
 * 넥사크로 색인 저장(4단계 M29). 사용자가 가진 문서·예제 폴더를 읽어 사용자 데이터 폴더(<데이터 폴더>\nexacro)에
 * 색인·컴포넌트 목록을 만든다. 프로젝트 안에는 쓰지 않고, 문서 원문을 복사하지 않는다(조각 글만).
 * 색인 머리에 출처 파일 목록·크기·해시를 남겨 문서가 바뀌면 낡았다고 알린다.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { decodeText } from "../fs/text.js";
import { buildIndex, chunkDoc, chunkExample, extractCatalog, htmlToText, type Chunk, type ChunkKind, type SearchIndexData } from "./search.js";

export const NEXACRO_INDEX_VERSION = 1;
const DOC_EXT = new Set([".md", ".markdown", ".txt", ".html", ".htm"]);
const EXAMPLE_EXT = new Set([".xfdl", ".xjs"]);
const SKIP_DIRS = new Set(["node_modules", ".git", ".svn"]);
/** 이보다 큰 파일은 건너뛴다 */
const MAX_FILE_BYTES = 5 * 1024 * 1024;

export interface IndexedFile {
  kind: ChunkKind;
  root: string;
  rel: string;
  size: number;
  sha256: string;
}

export interface NexacroIndexFile {
  version: number;
  createdAt: string;
  roots: { kind: ChunkKind; root: string }[];
  files: IndexedFile[];
  index: SearchIndexData;
}

/** 다른 패키지에서 쓰는 이름 */
export type NexacroBuildResult = BuildResult;

export interface BuildResult {
  file: NexacroIndexFile;
  catalog: Map<string, Set<string>>;
  skipped: string[];
}

export function nexacroDir(dataDir: string): string {
  return path.join(dataDir, "nexacro");
}

const indexPath = (dataDir: string): string => path.join(nexacroDir(dataDir), "index.json");
const catalogPath = (dataDir: string): string => path.join(nexacroDir(dataDir), "catalog.json");

function walk(root: string, exts: ReadonlySet<string>, out: string[], dir = root): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) walk(root, exts, out, full);
    } else if (entry.isFile() && exts.has(path.extname(entry.name).toLowerCase())) {
      out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
}

function listFiles(kind: ChunkKind, root: string): string[] {
  const out: string[] = [];
  walk(root, kind === "doc" ? DOC_EXT : EXAMPLE_EXT, out);
  return out.sort();
}

const sha = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

export function buildNexacroIndex(input: { docs?: readonly string[]; examples?: readonly string[] }): BuildResult {
  const roots = [
    ...(input.docs ?? []).map((r) => ({ kind: "doc" as const, root: path.resolve(r) })),
    ...(input.examples ?? []).map((r) => ({ kind: "example" as const, root: path.resolve(r) })),
  ];
  const chunks: Chunk[] = [];
  const files: IndexedFile[] = [];
  const skipped: string[] = [];
  const docTexts: { source: string; text: string }[] = [];
  for (const { kind, root } of roots) {
    if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`폴더가 아닙니다: ${root}`);
    for (const rel of listFiles(kind, root)) {
      const abs = path.join(root, ...rel.split("/"));
      const bytes = readFileSync(abs);
      // 건너뛴 파일도 목록에 남긴다(해시 없음) — 낡음 판정이 "추가"로 세지 않게
      if (bytes.length > MAX_FILE_BYTES) {
        skipped.push(`${rel}(너무 큼)`);
        files.push({ kind, root, rel, size: bytes.length, sha256: "" });
        continue;
      }
      const decoded = decodeText(bytes);
      if (decoded.binary) {
        skipped.push(`${rel}(바이너리)`);
        files.push({ kind, root, rel, size: bytes.length, sha256: "" });
        continue;
      }
      files.push({ kind, root, rel, size: bytes.length, sha256: sha(bytes) });
      // 출처 이름에 폴더 이름을 붙인다(문서·예제 폴더가 여럿일 때 구분)
      const source = `${path.basename(root)}/${rel}`;
      if (kind === "doc") {
        const text = /\.html?$/i.test(rel) ? htmlToText(decoded.text) : decoded.text;
        docTexts.push({ source, text });
        chunks.push(...chunkDoc(source, text));
      } else {
        chunks.push(...chunkExample(source, decoded.text));
      }
    }
  }
  return {
    file: { version: NEXACRO_INDEX_VERSION, createdAt: new Date().toISOString(), roots, files, index: buildIndex(chunks) },
    catalog: extractCatalog(docTexts),
    skipped,
  };
}

function writeAtomic(file: string, text: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, text, "utf8");
  renameSync(tmp, file);
}

export function saveNexacroIndex(dataDir: string, built: BuildResult): string {
  writeAtomic(indexPath(dataDir), JSON.stringify(built.file));
  const catalog = Object.fromEntries([...built.catalog].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, [...v].sort()]));
  writeAtomic(catalogPath(dataDir), `${JSON.stringify(catalog, null, 1)}\n`);
  return nexacroDir(dataDir);
}

const cache = new Map<string, { mtimeMs: number; value: unknown }>();

function readCached<T>(file: string, parse: (raw: unknown) => T | undefined): T | undefined {
  if (!existsSync(file)) return undefined;
  const mtimeMs = statSync(file).mtimeMs;
  const hit = cache.get(file);
  if (hit !== undefined && hit.mtimeMs === mtimeMs) return hit.value as T | undefined;
  let value: T | undefined;
  try {
    value = parse(JSON.parse(readFileSync(file, "utf8")) as unknown);
  } catch {
    value = undefined;
  }
  cache.set(file, { mtimeMs, value });
  return value;
}

/** 색인(없거나 깨졌거나 판이 다르면 undefined) */
export function loadNexacroIndex(dataDir: string): NexacroIndexFile | undefined {
  return readCached(indexPath(dataDir), (raw) => {
    const f = raw as Partial<NexacroIndexFile>;
    return f.version === NEXACRO_INDEX_VERSION && f.index !== undefined && Array.isArray(f.files) ? (f as NexacroIndexFile) : undefined;
  });
}

/** 컴포넌트·속성 목록(린트 규칙 6). 없거나 비었으면 undefined */
export function loadNexacroCatalog(dataDir: string): Map<string, Set<string>> | undefined {
  return readCached(catalogPath(dataDir), (raw) => {
    if (typeof raw !== "object" || raw === null) return undefined;
    const map = new Map<string, Set<string>>();
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      if (Array.isArray(v)) map.set(k, new Set(v.filter((x): x is string => typeof x === "string")));
    }
    return map.size === 0 ? undefined : map;
  });
}

/** 문서 폴더가 색인 뒤 바뀌었으면 이유 한 줄(파일 추가·삭제·내용 변경). 그대로면 undefined */
export function nexacroIndexStaleness(file: NexacroIndexFile): string | undefined {
  let changed = 0;
  let added = 0;
  let removed = 0;
  for (const { kind, root } of file.roots) {
    if (!existsSync(root)) return `출처 폴더가 없다: ${root}`;
    const known = new Map(file.files.filter((f) => f.root === root).map((f) => [f.rel, f]));
    const now = listFiles(kind, root);
    for (const rel of now) {
      const f = known.get(rel);
      if (f === undefined) {
        added++;
        continue;
      }
      known.delete(rel);
      const abs = path.join(root, ...rel.split("/"));
      const size = statSync(abs).size;
      if (size !== f.size || (f.sha256 !== "" && sha(readFileSync(abs)) !== f.sha256)) changed++;
    }
    removed += [...known.values()].length;
  }
  if (changed + added + removed === 0) return undefined;
  return `넥사크로 색인이 낡았다(바뀜 ${changed} · 추가 ${added} · 삭제 ${removed}) — codeagent nexacro index 로 다시 만든다`;
}
