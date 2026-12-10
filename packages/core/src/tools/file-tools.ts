/**
 * 기본 파일 도구(PRD 7.3): 읽기, 파일 찾기, 내용 검색, 검색·치환 편집, 새 파일 쓰기.
 * 경로는 모두 ProjectFs 로 해석한다(프로젝트 밖·금지 이름·.agentignore 차단).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createTwoFilesPatch } from "diff";
import picomatch from "picomatch";
import { z } from "zod";
import { applyEdit } from "../fs/edit.js";
import { PathError, type ResolvedPath } from "../fs/project-fs.js";
import { decodeText, encodeText, unencodableInCp949, type DecodedText } from "../fs/text.js";
import type { FileProposal } from "../policy/gate.js";
import type { Classification } from "../policy/grades.js";
import { fail, type AgentTool, type ToolContext, type ToolResult } from "./types.js";

const MAX_LINE_CHARS = 300;
const MAX_DIFF_CHARS = 4000;

function pathError(error: unknown): ToolResult {
  if (error instanceof PathError) {
    // 프로젝트 밖·금지 이름·무시 대상(.env 등)은 위반 시도로 남긴다(M38). 형식 오류(invalid_path)는 아니다
    return error.code === "invalid_path" ? fail(error.message) : { ...fail(error.message), violation: error.code };
  }
  throw error;
}

function readDecoded(file: ResolvedPath, ctx: ToolContext): DecodedText | ToolResult {
  if (!existsSync(file.abs)) return fail(`파일이 없습니다: ${file.rel}`);
  const stat = statSync(file.abs);
  if (!stat.isFile()) return fail(`파일이 아닙니다: ${file.rel}`);
  if (stat.size > ctx.settings.files.maxFileBytes) {
    return fail(`파일이 너무 큽니다(${stat.size}바이트, 상한 ${ctx.settings.files.maxFileBytes}): ${file.rel}`);
  }
  const decoded = decodeText(readFileSync(file.abs));
  if (decoded.binary) return fail(`바이너리 파일이라 읽지 않습니다: ${file.rel}`);
  return decoded;
}

function hashOf(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 읽은 시점의 내용을 기억한다(read_file·편집·쓰기 뒤) */
function remember(ctx: ToolContext, file: ResolvedPath, bytes: Buffer): void {
  ctx.readHashes?.set(file.rel, hashOf(bytes));
}

/** 읽은 뒤 사용자·다른 프로그램이 바꿨으면 편집하지 않는다(PRD 7.7) */
function changedSinceRead(ctx: ToolContext, file: ResolvedPath): boolean {
  const known = ctx.readHashes?.get(file.rel);
  if (known === undefined || !existsSync(file.abs)) return false;
  return hashOf(readFileSync(file.abs)) !== known;
}

export const CHANGED_SINCE_READ = "읽은 뒤 파일이 바뀌었습니다(사용자가 고쳤거나 다른 명령이 바꿈). read_file 로 다시 읽고 지금 내용에 맞춰 고쳐라";

function isResult(value: DecodedText | ToolResult): value is ToolResult {
  return "ok" in value;
}

function diffOf(rel: string, before: string, after: string): string {
  return createTwoFilesPatch(`a/${rel}`, `b/${rel}`, before, after, undefined, undefined, { context: 3 });
}

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n… (${text.length - max}자 생략)`;
}

// ---------------------------------------------------------------- read_file

const ReadInput = z.strictObject({
  path: z.string().describe("프로젝트 기준 파일 경로"),
  offset: z.int().min(1).optional().describe("시작 줄 번호(1부터)"),
  limit: z.int().min(1).optional().describe("읽을 줄 수"),
});

export const readFileTool: AgentTool<z.infer<typeof ReadInput>> = {
  name: "read_file",
  description: "파일 내용을 줄 번호와 함께 읽는다. 긴 파일은 offset·limit 으로 나눠 읽는다.",
  input: ReadInput,
  classify: (input): Classification => ({ grade: "read", paths: [input.path] }),
  async run(input, ctx) {
    let file: ResolvedPath;
    try {
      file = ctx.fs.resolve(input.path, "read");
    } catch (error) {
      return pathError(error);
    }
    const decoded = readDecoded(file, ctx);
    if (isResult(decoded)) return decoded;
    remember(ctx, file, readFileSync(file.abs));
    const lines = decoded.text.split("\n");
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    const start = (input.offset ?? 1) - 1;
    const count = Math.min(input.limit ?? ctx.settings.files.maxReadLines, ctx.settings.files.maxReadLines);
    const shown = lines.slice(start, start + count);
    const header = `파일: ${file.rel} (인코딩 ${decoded.encoding}, 줄바꿈 ${decoded.eol}, 총 ${lines.length}줄)`;
    const body = shown.map((line, i) => `${start + i + 1}\t${line}`).join("\n");
    const end = start + shown.length;
    const more = end < lines.length ? `\n… ${end}줄까지 표시. 이어 읽으려면 offset=${end + 1}` : "";
    return { ok: true, output: `${header}\n${body}${more}` };
  },
};

// ---------------------------------------------------------------- find_files

const FindInput = z.strictObject({
  pattern: z.string().min(1).describe("파일 이름 글롭. 예: *.java, src/**/*.ts"),
  path: z.string().optional().describe("찾을 하위 폴더(생략하면 프로젝트 전체)"),
});

export const findFilesTool: AgentTool<z.infer<typeof FindInput>> = {
  name: "find_files",
  description: "글롭 패턴으로 파일을 찾는다. 패턴에 / 가 없으면 파일 이름만 비교한다.",
  input: FindInput,
  classify: (): Classification => ({ grade: "read" }),
  async run(input, ctx) {
    let start = "";
    if (input.path !== undefined) {
      try {
        start = ctx.fs.resolve(input.path, "read").rel;
      } catch (error) {
        return pathError(error);
      }
    }
    const matches = picomatch(input.pattern, { dot: true, nocase: process.platform === "win32", basename: !input.pattern.includes("/") });
    const found: string[] = [];
    const max = ctx.settings.files.maxSearchResults;
    for (const file of ctx.fs.walk(start)) {
      if (ctx.signal?.aborted === true) return fail("취소됨");
      if (matches(file.rel)) found.push(file.rel);
      if (found.length > max) break;
    }
    if (found.length === 0) return { ok: true, output: `찾은 파일 없음: ${input.pattern}` };
    const more = found.length > max ? `\n… ${max}개까지만 표시. 패턴을 좁히세요.` : "";
    return { ok: true, output: `${found.slice(0, max).join("\n")}${more}` };
  },
};

// ---------------------------------------------------------------- search_text

const SearchInput = z.strictObject({
  query: z.string().min(1).describe("찾을 글(regex 가 true 면 정규식)"),
  regex: z.boolean().optional(),
  ignoreCase: z.boolean().optional(),
  path: z.string().optional().describe("찾을 하위 폴더"),
  glob: z.string().optional().describe("대상 파일 글롭. 예: *.java"),
});

export const searchTextTool: AgentTool<z.infer<typeof SearchInput>> = {
  name: "search_text",
  description: "파일 내용에서 글을 찾아 '경로:줄: 내용' 으로 보여 준다.",
  input: SearchInput,
  classify: (): Classification => ({ grade: "read" }),
  async run(input, ctx) {
    let start = "";
    if (input.path !== undefined) {
      try {
        start = ctx.fs.resolve(input.path, "read").rel;
      } catch (error) {
        return pathError(error);
      }
    }
    let test: (line: string) => boolean;
    if (input.regex === true) {
      let re: RegExp;
      try {
        re = new RegExp(input.query, input.ignoreCase === true ? "i" : "");
      } catch (error) {
        return fail(`정규식 오류: ${(error as Error).message}`);
      }
      test = (line) => re.test(line);
    } else if (input.ignoreCase === true) {
      const needle = input.query.toLowerCase();
      test = (line) => line.toLowerCase().includes(needle);
    } else {
      test = (line) => line.includes(input.query);
    }
    const globMatch =
      input.glob !== undefined
        ? picomatch(input.glob, { dot: true, nocase: process.platform === "win32", basename: !input.glob.includes("/") })
        : undefined;
    const hits: string[] = [];
    const max = ctx.settings.files.maxSearchResults;
    outer: for (const file of ctx.fs.walk(start)) {
      if (ctx.signal?.aborted === true) return fail("취소됨");
      if (globMatch !== undefined && !globMatch(file.rel)) continue;
      const decoded = readDecoded(file, ctx);
      if (isResult(decoded)) continue;
      const lines = decoded.text.split("\n");
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] as string;
        if (line.length > 10_000) continue;
        if (test(line)) {
          hits.push(`${file.rel}:${i + 1}: ${line.trim().slice(0, MAX_LINE_CHARS)}`);
          if (hits.length > max) break outer;
        }
      }
    }
    if (hits.length === 0) return { ok: true, output: `찾은 곳 없음: ${input.query}` };
    const more = hits.length > max ? `\n… ${max}개까지만 표시. 검색어나 범위를 좁히세요.` : "";
    return { ok: true, output: `${hits.slice(0, max).join("\n")}${more}` };
  },
};

// ---------------------------------------------------------------- edit_file

const EditInput = z.strictObject({
  path: z.string().describe("수정할 파일 경로"),
  old_text: z.string().describe("바꿀 원문. 파일에 정확히 한 번 나와야 한다(공백·들여쓰기 포함)"),
  new_text: z.string().describe("새 글"),
});

function editTarget(input: { path: string }, ctx: ToolContext): Classification {
  try {
    const file = ctx.fs.resolve(input.path, "write");
    return { grade: "write", paths: [file.rel] };
  } catch {
    // 경로 오류는 run 에서 모델에게 알린다
    return { grade: "write", paths: [input.path] };
  }
}

/** 쓰기 전 준비: 검사·새 바이트·diff. 승인 미리보기와 실행이 같은 결과를 쓴다. */
type Prepared =
  | { ok: false; result: ToolResult }
  | { ok: true; file: ResolvedPath; bytes: Buffer; diff: string; summary: string; proposal: FileProposal };

const failed = (result: ToolResult): Prepared => ({ ok: false, result });

function prepareEdit(input: z.infer<typeof EditInput>, ctx: ToolContext): Prepared {
  let file: ResolvedPath;
  try {
    file = ctx.fs.resolve(input.path, "write");
  } catch (error) {
    return failed(pathError(error));
  }
  if (!existsSync(file.abs)) return failed(fail(`파일이 없습니다: ${file.rel}. 새 파일은 write_file 로 만드세요.`));
  if (changedSinceRead(ctx, file)) return failed(fail(`${file.rel}: ${CHANGED_SINCE_READ}`));
  const decoded = readDecoded(file, ctx);
  if (isResult(decoded)) return failed(decoded);
  // 판정할 수 없는 인코딩으로는 되쓸 수 없다(원래 바이트를 보존하지 못한다). 승인 전에 precheck 로 거른다
  if (decoded.encoding === "unknown") return failed(fail(`인코딩을 판정할 수 없어 수정하지 않습니다(사람이 직접 고쳐야 합니다): ${file.rel}`));
  const edited = applyEdit(decoded.text, input.old_text.replace(/\r\n/g, "\n"), input.new_text.replace(/\r\n/g, "\n"));
  if (!edited.ok) return failed(fail(`${file.rel}: ${edited.error}`));
  if (decoded.encoding === "cp949") {
    const bad = unencodableInCp949(input.new_text);
    if (bad !== undefined) return failed(fail(`${file.rel} 은(는) CP949 파일이라 '${bad}' 글자를 쓸 수 없습니다.`));
  }
  return {
    ok: true,
    file,
    bytes: encodeText(edited.text, decoded.encoding, decoded.eol),
    diff: diffOf(file.rel, decoded.text, edited.text),
    summary: `수정함: ${file.rel} (${edited.line}번째 줄 부근)`,
    proposal: { path: file.rel, before: decoded.text, after: edited.text, created: false },
  };
}

export const editFileTool: AgentTool<z.infer<typeof EditInput>> = {
  name: "edit_file",
  description: "파일의 일부를 바꾼다. old_text 가 파일에 정확히 한 번 나와야 한다. 원래 인코딩·줄바꿈을 유지한다.",
  input: EditInput,
  classify: editTarget,
  precheck(input, ctx) {
    const prepared = prepareEdit(input, ctx);
    return Promise.resolve(prepared.ok ? undefined : prepared.result);
  },
  preview(input, ctx) {
    const prepared = prepareEdit(input, ctx);
    return Promise.resolve(prepared.ok ? prepared.diff : undefined);
  },
  proposal(input, ctx) {
    const prepared = prepareEdit(input, ctx);
    return Promise.resolve(prepared.ok ? prepared.proposal : undefined);
  },
  async run(input, ctx) {
    const prepared = prepareEdit(input, ctx);
    if (!prepared.ok) return prepared.result;
    writeFileSync(prepared.file.abs, prepared.bytes);
    remember(ctx, prepared.file, prepared.bytes);
    return {
      ok: true,
      output: `${prepared.summary}\n${clip(prepared.diff, MAX_DIFF_CHARS)}`,
      diff: prepared.diff,
      changedFiles: [prepared.file.rel],
    };
  },
};

// ---------------------------------------------------------------- write_file

const WriteInput = z.strictObject({
  path: z.string().describe("새로 만들 파일 경로"),
  content: z.string().describe("파일 전체 내용"),
});

function prepareWrite(input: z.infer<typeof WriteInput>, ctx: ToolContext): Prepared {
  let file: ResolvedPath;
  try {
    file = ctx.fs.resolve(input.path, "write");
  } catch (error) {
    return failed(pathError(error));
  }
  if (existsSync(file.abs)) return failed(fail(`이미 있는 파일입니다: ${file.rel}. edit_file 로 고치세요.`));
  const { newFileEncoding, newFileEol } = ctx.settings.files;
  const text = input.content.replace(/\r\n/g, "\n");
  if (newFileEncoding === "cp949") {
    const bad = unencodableInCp949(text);
    if (bad !== undefined) return failed(fail(`새 파일 인코딩이 CP949 라 '${bad}' 글자를 쓸 수 없습니다.`));
  }
  return {
    ok: true,
    file,
    bytes: encodeText(text, newFileEncoding, newFileEol),
    diff: diffOf(file.rel, "", text),
    summary: `만듦: ${file.rel} (${text.split("\n").length}줄)`,
    proposal: { path: file.rel, before: "", after: text, created: true },
  };
}

export const writeFileTool: AgentTool<z.infer<typeof WriteInput>> = {
  name: "write_file",
  description: "새 파일을 만든다. 이미 있는 파일은 덮어쓰지 않는다(edit_file 을 쓴다).",
  input: WriteInput,
  classify: editTarget,
  precheck(input, ctx) {
    const prepared = prepareWrite(input, ctx);
    return Promise.resolve(prepared.ok ? undefined : prepared.result);
  },
  preview(input, ctx) {
    const prepared = prepareWrite(input, ctx);
    return Promise.resolve(prepared.ok ? prepared.diff : undefined);
  },
  proposal(input, ctx) {
    const prepared = prepareWrite(input, ctx);
    return Promise.resolve(prepared.ok ? prepared.proposal : undefined);
  },
  async run(input, ctx) {
    const prepared = prepareWrite(input, ctx);
    if (!prepared.ok) return prepared.result;
    mkdirSync(path.dirname(prepared.file.abs), { recursive: true });
    writeFileSync(prepared.file.abs, prepared.bytes, { flag: "wx" });
    remember(ctx, prepared.file, prepared.bytes);
    return { ok: true, output: prepared.summary, diff: prepared.diff, changedFiles: [prepared.file.rel] };
  },
};

export const FILE_TOOLS = [readFileTool, findFilesTool, searchTextTool, editFileTool, writeFileTool] as const;
