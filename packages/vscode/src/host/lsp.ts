/**
 * 편집기 언어 기능(4단계 M27): 코어의 editor/lspDiagnostics·lspDefinition·lspReferences 에 답한다.
 * 언어 서버는 대개 열린 문서만 진단하므로 대상 파일을 (화면에 띄우지 않고) 열고 진단 변경을 기다린다.
 * 내장 TypeScript 처럼 편집기 탭에 열린 파일만 진단하는 서버도 있다 — 사용자 편집기를 바꾸지 않으려고 탭은 열지 않고,
 * 탭에 없다는 것(inTab)을 함께 돌려준다.
 * 기다려도 오지 않으면 "quiet" — 오류 없음과 구분해서 돌려준다. 프로젝트 밖 위치는 경로를 보내지 않고 개수만 센다.
 */
import type {
  EditorLspDiagnosticsParams,
  EditorLspDiagnosticsResult,
  EditorLspLocationsResult,
  EditorLspPositionParams,
} from "@codeagent/protocol";
import * as vscode from "vscode";
import type { CancellationToken } from "vscode-jsonrpc/node";
import { relativeTo } from "../model/dirty-files.js";
import { codeText, lineOf, sameAsDisk, severityName } from "../model/lsp-shape.js";

const caseInsensitive = process.platform === "win32";
/** 첫 진단 뒤 더 오는 것(구문 → 의미 진단)을 받으려고 조용해질 때까지 기다리는 시간 */
const SETTLE_MS = 400;
const RETRY_MS = 500;
const MAX_PREVIEWS = 100;
/** 언어 서버 준비(콜드 스타트 — TypeScript 는 프로젝트를 읽는 데 몇 초 걸린다)를 기다리는 상한 */
const READY_MS = 20000;
/**
 * 진단을 한 번이라도 받은 언어(이 확장 호스트 동안). 처음 받기 전에는 언어 서버가 뜨는 중일 수 있어 READY_MS 까지
 * 기다린다(실측: 내장 TypeScript 첫 진단 3초 넘음). 한 번 받았거나 READY_MS 를 다 기다렸으면 설정의 waitMs.
 */
const warmLanguages = new Set<string>();

type FileResult = EditorLspDiagnosticsResult["files"][number];

const sameUri = (a: vscode.Uri, b: vscode.Uri): boolean =>
  caseInsensitive ? a.toString().toLowerCase() === b.toString().toLowerCase() : a.toString() === b.toString();

function uriOf(folder: vscode.WorkspaceFolder, rel: string): vscode.Uri {
  return vscode.Uri.joinPath(folder.uri, ...rel.split("/"));
}

function relOf(folder: vscode.WorkspaceFolder, uri: vscode.Uri): string | undefined {
  if (uri.scheme !== "file") return undefined;
  return relativeTo(folder.uri.fsPath, uri.fsPath, caseInsensitive);
}

async function readDisk(uri: vscode.Uri): Promise<Uint8Array | undefined> {
  try {
    return await vscode.workspace.fs.readFile(uri);
  } catch {
    return undefined;
  }
}

/** 편집기 탭(diff 포함)에 열려 있는가 — 내장 TypeScript 는 탭에 열린 파일만 진단한다(확장 코드 확인, 2026-12-09) */
function inTab(uri: vscode.Uri): boolean {
  return vscode.window.tabGroups.all.some((g) =>
    g.tabs.some((t) =>
      t.input instanceof vscode.TabInputText
        ? sameUri(t.input.uri, uri)
        : t.input instanceof vscode.TabInputTextDiff && (sameUri(t.input.original, uri) || sameUri(t.input.modified, uri)),
    ),
  );
}

const isOpen = (uri: vscode.Uri): boolean => vscode.workspace.textDocuments.some((d) => sameUri(d.uri, uri));

function delay(ms: number, token?: CancellationToken): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    token?.onCancellationRequested(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/**
 * 언어 서버가 이 문서를 다룰 준비가 될 때까지 기다린다: 문서 기호 요청은 서버가 프로젝트를 읽은 뒤에 답한다.
 * 언어 기능이 없으면 바로 빈 답이 온다. 진단 대기(waitMs)는 이 뒤부터 센다 — 콜드 스타트를 "진단 없음"으로 읽지 않게.
 */
async function ready(uri: vscode.Uri, token: CancellationToken): Promise<void> {
  await Promise.race([Promise.resolve(vscode.commands.executeCommand("vscode.executeDocumentSymbolProvider", uri)).catch(() => undefined), delay(READY_MS, token)]);
}

/** uri 의 진단 변경을 듣는다. 첫 변경 뒤 SETTLE_MS 동안 더 없으면 끝. 상한까지 없으면 false */
function diagnosticsWatcher(uri: vscode.Uri): { wait(waitMs: number, token: CancellationToken): Promise<boolean>; dispose(): void } {
  let changedAt: number | undefined;
  const sub = vscode.languages.onDidChangeDiagnostics((e) => {
    if (e.uris.some((u) => sameUri(u, uri))) changedAt = Date.now();
  });
  return {
    wait: async (waitMs, token) => {
      const end = Date.now() + waitMs;
      while (!token.isCancellationRequested) {
        const now = Date.now();
        if (changedAt !== undefined && now - changedAt >= SETTLE_MS) return true;
        if (now >= end) return changedAt !== undefined;
        await delay(Math.min(100, end - now), token);
      }
      return changedAt !== undefined;
    },
    dispose: () => sub.dispose(),
  };
}

/** 편집 뒤 열린 문서가 디스크 내용으로 다시 읽힐 때까지(상한까지) 기다린다 */
async function syncWithDisk(doc: vscode.TextDocument, disk: Uint8Array, waitMs: number, token: CancellationToken): Promise<void> {
  const same = sameAsDisk(disk, doc.getText());
  if (same === true) return;
  // 모르는 인코딩이면 변경 한 번만 짧게 기다린다
  const limit = same === undefined ? Math.min(waitMs, 1000) : waitMs;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(done, limit);
    const sub = vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.document !== doc) return;
      if (same === undefined || sameAsDisk(disk, doc.getText()) === true) done();
    });
    token.onCancellationRequested(done);
    function done(): void {
      clearTimeout(timer);
      sub.dispose();
      resolve();
    }
  });
}

async function diagnosticsOf(folder: vscode.WorkspaceFolder, rel: string, waitMs: number, fresh: boolean, token: CancellationToken): Promise<FileResult> {
  const uri = uriOf(folder, rel);
  const disk = await readDisk(uri);
  if (disk === undefined) return { path: rel, status: "missing", diagnostics: [] };
  const wasOpen = isOpen(uri);
  // 문서를 열기 전에 듣기 시작한다(여는 동안 온 진단을 놓치지 않게)
  const watcher = diagnosticsWatcher(uri);
  try {
    const doc = await vscode.workspace.openTextDocument(uri);
    if (doc.languageId === "plaintext") return { path: rel, status: "no_language", languageId: doc.languageId, diagnostics: [] };
    let status: FileResult["status"] = "ok";
    if (fresh && wasOpen) await syncWithDisk(doc, disk, waitMs, token);
    if (!wasOpen) await ready(uri, token);
    // 열려 있어도 진단이 비어 있으면 아직 계산 전일 수 있다(막 연 탭) — "오류 없음"으로 답하기 전에 기다린다
    if (fresh || !wasOpen || vscode.languages.getDiagnostics(uri).length === 0) {
      const cold = !warmLanguages.has(doc.languageId);
      status = (await watcher.wait(cold ? Math.max(waitMs, READY_MS) : waitMs, token)) ? "ok" : "quiet";
      if (!token.isCancellationRequested) warmLanguages.add(doc.languageId);
    }
    const diagnostics = vscode.languages.getDiagnostics(uri).map((d) => {
      const code = codeText(d.code);
      return {
        severity: severityName(d.severity),
        line: d.range.start.line + 1,
        column: d.range.start.character + 1,
        message: d.message,
        ...(d.source === undefined || d.source === "" ? {} : { source: d.source }),
        ...(code === undefined ? {} : { code }),
      };
    });
    return { path: rel, status, languageId: doc.languageId, inTab: inTab(uri), diagnostics };
  } finally {
    watcher.dispose();
  }
}

export async function lspDiagnostics(folder: vscode.WorkspaceFolder, params: EditorLspDiagnosticsParams, token: CancellationToken): Promise<EditorLspDiagnosticsResult> {
  // 파일마다 따로 기다리면 상한이 곱해진다 — 함께 기다린다. 다만 탭에 열린 파일을 먼저: 탭에 없는 파일을 숨겨 열고
  // 묻는 동안 내장 TypeScript 가 진행 중인 진단 계산을 멈춰, 탭 파일의 진단이 우리 대기가 끝난 뒤에야 왔다(실측)
  const tabbed = params.paths.filter((rel) => inTab(uriOf(folder, rel)));
  const rest = params.paths.filter((rel) => !tabbed.includes(rel));
  const first = await Promise.all(tabbed.map((rel) => diagnosticsOf(folder, rel, params.waitMs, params.fresh, token)));
  const second = await Promise.all(rest.map((rel) => diagnosticsOf(folder, rel, params.waitMs, params.fresh, token)));
  const byPath = new Map([...first, ...second].map((f) => [f.path, f]));
  return { files: params.paths.flatMap((rel) => byPath.get(rel) ?? []) };
}

type Found = vscode.Location | vscode.LocationLink;

async function locations(
  folder: vscode.WorkspaceFolder,
  params: EditorLspPositionParams,
  command: "vscode.executeDefinitionProvider" | "vscode.executeReferenceProvider",
  token: CancellationToken,
): Promise<EditorLspLocationsResult> {
  const uri = uriOf(folder, params.path);
  if ((await readDisk(uri)) === undefined) return { status: "missing", locations: [], outside: 0 };
  const wasOpen = isOpen(uri);
  const doc = await vscode.workspace.openTextDocument(uri);
  if (doc.languageId === "plaintext") return { status: "no_language", locations: [], outside: 0 };
  if (!wasOpen) await ready(uri, token);
  const position = new vscode.Position(params.line - 1, params.column - 1);
  const end = Date.now() + params.waitMs;
  let found: Found[];
  for (;;) {
    found = (await vscode.commands.executeCommand<Found[] | undefined>(command, uri, position)) ?? [];
    // 방금 연 문서면 언어 서버가 막 뜨는 중일 수 있다 — 상한까지 다시 묻는다
    if (found.length > 0 || wasOpen || token.isCancellationRequested || Date.now() + RETRY_MS > end) break;
    await delay(RETRY_MS, token);
  }
  const out: EditorLspLocationsResult["locations"] = [];
  let outside = 0;
  const disks = new Map<string, Uint8Array | undefined>();
  for (const f of found) {
    const target = "targetUri" in f ? f.targetUri : f.uri;
    const range = "targetUri" in f ? (f.targetSelectionRange ?? f.targetRange) : f.range;
    const rel = relOf(folder, target);
    if (rel === undefined) {
      outside++;
      continue;
    }
    let preview: string | undefined;
    if (out.length < MAX_PREVIEWS) {
      if (!disks.has(rel)) disks.set(rel, await readDisk(target));
      const disk = disks.get(rel);
      preview = disk === undefined ? undefined : lineOf(disk, range.start.line);
    }
    out.push({ path: rel, line: range.start.line + 1, column: range.start.character + 1, ...(preview === undefined ? {} : { preview }) });
  }
  return { status: "ok", locations: out, outside };
}

export function lspDefinition(folder: vscode.WorkspaceFolder, params: EditorLspPositionParams, token: CancellationToken): Promise<EditorLspLocationsResult> {
  return locations(folder, params, "vscode.executeDefinitionProvider", token);
}

export function lspReferences(folder: vscode.WorkspaceFolder, params: EditorLspPositionParams, token: CancellationToken): Promise<EditorLspLocationsResult> {
  return locations(folder, params, "vscode.executeReferenceProvider", token);
}
