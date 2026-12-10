/**
 * 인라인 편집(UI 채팅 3단계, Ctrl+I): 고른 줄 + 지시 → 코어(edit/inline, 모델 한 번) → 편집기 안 제안.
 * 바뀐 묶음마다 원래 줄(빨강)과 새 줄(초록)을 함께 넣고, CodeLens 로 묶음별 받기·버리기를 한다.
 * 넣기 전에 체크포인트를 하나 만든다(디스크 기준 — 저장하지 않은 편집기 내용은 편집기 되돌리기로).
 */
import path from "node:path";
import * as vscode from "vscode";
import { Methods, type CheckpointCreateResult, type InlineEditResult } from "@codeagent/protocol";
import type { CoreClient } from "./core/core-client.js";
import { lineSegments, mergedView, resolveHunk, shiftHunks, type Hunk } from "./model/inline-diff.js";
import { relativeTo } from "./host/context.js";

const CONTEXT_LINES = 40;
const CONTEXT_KEY = "codeagent.inlineEditPending";

interface Pending {
  uri: string;
  hunks: Hunk[];
  eol: string;
  model: string;
}

export interface InlineEditDeps {
  /** 폴더의 코어(없으면 시작) — 작업 중이면 거절한다 */
  core(folder: vscode.WorkspaceFolder): Promise<CoreClient | undefined>;
  busy(folder: vscode.WorkspaceFolder): boolean;
  trusted(): boolean;
  log(line: string): void;
}

export class InlineEdit implements vscode.CodeLensProvider, vscode.Disposable {
  private pending: Pending | undefined;
  /** 우리가 넣는 편집(문서 변경 이벤트에서 빼고 본다) */
  private applying = 0;
  private readonly removed = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.removedLineBackground"),
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.deletedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    textDecoration: "line-through",
  });
  private readonly added = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("diffEditor.insertedLineBackground"),
    overviewRulerColor: new vscode.ThemeColor("editorOverviewRuler.addedForeground"),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  private readonly lensChanged = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.lensChanged.event;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(private readonly deps: InlineEditDeps) {
    this.disposables.push(
      this.removed,
      this.added,
      this.lensChanged,
      vscode.languages.registerCodeLensProvider({ scheme: "file" }, this),
      vscode.workspace.onDidChangeTextDocument((e) => this.onDocumentChange(e)),
      vscode.window.onDidChangeVisibleTextEditors(() => this.decorate()),
      vscode.workspace.onDidCloseTextDocument((d) => {
        if (d.uri.toString() === this.pending?.uri) this.end("편집기를 닫아 인라인 편집 제안을 끝냈습니다");
      }),
    );
  }

  dispose(): void {
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, false);
    for (const d of this.disposables) d.dispose();
  }

  /** Ctrl+I. instruction 을 주면(명령 인자 — 키 바인딩 args·시험) 입력 창을 건너뛴다 */
  async start(given?: string): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    if (editor === undefined || editor.document.uri.scheme !== "file") {
      void vscode.window.showInformationMessage("CodeAgent: 프로젝트 파일의 편집기에서 줄을 고른 뒤 쓰세요.");
      return;
    }
    if (this.pending !== undefined) {
      void vscode.window.showWarningMessage("CodeAgent: 앞 인라인 편집 제안을 먼저 받거나 버리세요(Ctrl+Shift+Enter · Ctrl+Shift+Backspace).");
      return;
    }
    const doc = editor.document;
    const folder = vscode.workspace.getWorkspaceFolder(doc.uri);
    const rel = folder === undefined ? undefined : relativeTo(folder, doc.uri);
    if (folder === undefined || rel === undefined) {
      void vscode.window.showWarningMessage("CodeAgent: 열린 폴더 안의 파일만 인라인 편집할 수 있습니다.");
      return;
    }
    if (!this.deps.trusted()) {
      void vscode.window.showWarningMessage("CodeAgent: 신뢰하지 않은 폴더는 읽기 전용입니다.");
      return;
    }
    if (this.deps.busy(folder)) {
      void vscode.window.showWarningMessage("CodeAgent: 작업이 진행 중입니다 — 끝난 뒤 다시 하세요.");
      return;
    }
    const sel = editor.selection;
    const first = sel.start.line;
    // 다음 줄 맨 앞에서 끝난 선택은 그 줄을 넣지 않는다
    const last = sel.isEmpty ? first : sel.end.character === 0 && sel.end.line > first ? sel.end.line - 1 : sel.end.line;
    const range = new vscode.Range(first, 0, last, doc.lineAt(last).text.length);
    const instruction = given ?? await vscode.window.showInputBox({
      title: `CodeAgent 인라인 편집 — ${path.posix.basename(rel)} ${first + 1}–${last + 1}줄`,
      prompt: "고른 줄을 어떻게 고칠까요? 모델 한 번으로 고른 줄만 바꿉니다(도구·명령 없음).",
      placeHolder: "예: null 이면 빈 목록을 돌려주게",
      ignoreFocusOut: true,
    });
    if (instruction === undefined || instruction.trim() === "") return;
    const eol = doc.eol === vscode.EndOfLine.CRLF ? "\r\n" : "\n";
    const selected = doc.getText(range);
    const before = doc.getText(new vscode.Range(Math.max(0, first - CONTEXT_LINES), 0, first, 0));
    const afterStart = Math.min(doc.lineCount - 1, last + 1);
    const after = last + 1 >= doc.lineCount ? "" : doc.getText(new vscode.Range(afterStart, 0, Math.min(doc.lineCount - 1, last + CONTEXT_LINES), Number.MAX_SAFE_INTEGER));
    const version = doc.version;

    let result: InlineEditResult | undefined;
    try {
      result = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: "CodeAgent: 인라인 편집 중…", cancellable: true },
        async (_progress, token) => {
          const core = await this.deps.core(folder);
          if (core === undefined) return undefined;
          return core.request<InlineEditResult>(
            Methods.editInline,
            { path: rel, startLine: first + 1, endLine: last + 1, selected, before: before.replace(/\r?\n$/, ""), after, instruction, languageId: doc.languageId },
            token,
          );
        },
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (/cancel/i.test(message)) return;
      void vscode.window.showErrorMessage(`CodeAgent: 인라인 편집을 하지 못했습니다 — ${message}`);
      return;
    }
    if (result === undefined) return;
    if (doc.version !== version) {
      void vscode.window.showWarningMessage("CodeAgent: 기다리는 동안 파일이 바뀌어 제안을 넣지 않았습니다. 다시 하세요.");
      return;
    }
    const oldLines = selected.split(/\r?\n/);
    const newLines = result.replacement.replace(/\r?\n$/, "").split(/\r?\n/);
    const segments = lineSegments(oldLines, newLines);
    const view = mergedView(segments, first);
    if (view.hunks.length === 0) {
      void vscode.window.showInformationMessage(`CodeAgent: 바꿀 것이 없다는 답입니다(${result.model}).`);
      return;
    }
    // 넣기 전 체크포인트(디스크 기준)
    try {
      const core = await this.deps.core(folder);
      const cp = await core?.request<CheckpointCreateResult>(Methods.checkpointCreate, { label: `인라인 편집 전(${rel})` });
      if (cp !== undefined) this.deps.log(`[${folder.name}] 인라인 편집 전 체크포인트 ${cp.id.slice(0, 8)}${cp.created ? "" : "(바뀐 것 없음 — 직전 것)"}`);
    } catch (error) {
      this.deps.log(`[${folder.name}] 인라인 편집 전 체크포인트를 만들지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    }
    this.pending = { uri: doc.uri.toString(), hunks: view.hunks, eol, model: result.model };
    const ok = await this.replace(doc, range, view.lines.join(eol));
    if (!ok) {
      this.pending = undefined;
      void vscode.window.showErrorMessage("CodeAgent: 편집기에 제안을 넣지 못했습니다.");
      return;
    }
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, true);
    this.refresh();
    const tokens = result.promptTokens === undefined ? "" : ` · 입력 ${result.promptTokens} · 출력 ${result.completionTokens ?? 0} 토큰`;
    vscode.window.setStatusBarMessage(`CodeAgent: 인라인 편집 제안 ${view.hunks.length}곳 (${result.model}${tokens}) — Ctrl+Shift+Enter 모두 받기 · Ctrl+Shift+Backspace 모두 버리기`, 8000);
  }

  /** 묶음 하나(id) 또는 모두(id 없음) 받기·버리기 */
  async resolve(accept: boolean, id?: number): Promise<void> {
    const p = this.pending;
    if (p === undefined) return;
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === p.uri);
    if (doc === undefined) {
      this.end();
      return;
    }
    const ids = id === undefined ? [...p.hunks].sort((a, b) => b.start - a.start).map((h) => h.id) : [id];
    const edit = new vscode.WorkspaceEdit();
    let hunks = p.hunks;
    // 아래 묶음부터 지우면 위 묶음의 위치가 그대로다
    for (const hid of ids) {
      const r = resolveHunk(hunks, hid, accept);
      if (r === undefined) continue;
      if (r.remove.count > 0) edit.delete(doc.uri, lineBlock(doc, r.remove.start, r.remove.count));
      hunks = r.hunks;
    }
    this.applying++;
    try {
      await vscode.workspace.applyEdit(edit);
    } finally {
      this.applying--;
    }
    p.hunks = hunks;
    if (hunks.length === 0) this.end(accept ? "인라인 편집 제안을 반영했습니다(저장은 직접)" : "인라인 편집 제안을 버렸습니다");
    else this.refresh();
  }

  /** 시험·상태 보기용: 남은 묶음 */
  get pendingHunks(): readonly Hunk[] {
    return this.pending?.hunks ?? [];
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const p = this.pending;
    if (p === undefined || document.uri.toString() !== p.uri) return [];
    const lenses: vscode.CodeLens[] = [];
    const sorted = [...p.hunks].sort((a, b) => a.start - b.start);
    sorted.forEach((h, index) => {
      const at = new vscode.Range(h.start, 0, h.start, 0);
      lenses.push(
        new vscode.CodeLens(at, { title: "✓ 받기", command: "codeagent.inlineAccept", arguments: [h.id], tooltip: "이 묶음의 새 줄을 남긴다" }),
        new vscode.CodeLens(at, { title: "✗ 버리기", command: "codeagent.inlineReject", arguments: [h.id], tooltip: "이 묶음의 원래 줄을 남긴다" }),
      );
      if (index === 0 && sorted.length > 1) {
        lenses.push(
          new vscode.CodeLens(at, { title: `모두 받기(${sorted.length}) Ctrl+Shift+Enter`, command: "codeagent.inlineAccept", arguments: [] }),
          new vscode.CodeLens(at, { title: "모두 버리기 Ctrl+Shift+Backspace", command: "codeagent.inlineReject", arguments: [] }),
        );
      }
    });
    return lenses;
  }

  private async replace(doc: vscode.TextDocument, range: vscode.Range, text: string): Promise<boolean> {
    const edit = new vscode.WorkspaceEdit();
    edit.replace(doc.uri, range, text);
    this.applying++;
    try {
      return await vscode.workspace.applyEdit(edit);
    } finally {
      this.applying--;
    }
  }

  private onDocumentChange(e: vscode.TextDocumentChangeEvent): void {
    const p = this.pending;
    if (p === undefined || this.applying > 0 || e.document.uri.toString() !== p.uri || e.contentChanges.length === 0) return;
    let hunks: Hunk[] | undefined = p.hunks;
    // 변경은 문서 뒤쪽부터 온다고 가정하지 않는다 — 아래쪽부터 하나씩 옮긴다
    const changes = [...e.contentChanges].sort((a, b) => b.range.start.line - a.range.start.line);
    for (const c of changes) {
      if (hunks === undefined) break;
      hunks = shiftHunks(hunks, { startLine: c.range.start.line, endLine: c.range.end.line, addedLines: c.text.split("\n").length - 1 });
    }
    if (hunks === undefined) {
      this.end("제안 줄을 직접 고쳐 인라인 편집 제안 표시를 끝냈습니다(지금 글이 그대로 남습니다)");
      return;
    }
    p.hunks = hunks;
    this.refresh();
  }

  private end(message?: string): void {
    this.pending = undefined;
    void vscode.commands.executeCommand("setContext", CONTEXT_KEY, false);
    this.refresh();
    if (message !== undefined) vscode.window.setStatusBarMessage(`CodeAgent: ${message}`, 6000);
  }

  private refresh(): void {
    this.decorate();
    this.lensChanged.fire();
  }

  private decorate(): void {
    const p = this.pending;
    for (const editor of vscode.window.visibleTextEditors) {
      if (p === undefined || editor.document.uri.toString() !== p.uri) {
        editor.setDecorations(this.removed, []);
        editor.setDecorations(this.added, []);
        continue;
      }
      const removed: vscode.Range[] = [];
      const added: vscode.Range[] = [];
      for (const h of p.hunks) {
        for (let i = 0; i < h.old.length; i++) removed.push(new vscode.Range(h.start + i, 0, h.start + i, 0));
        for (let i = 0; i < h.new.length; i++) added.push(new vscode.Range(h.start + h.old.length + i, 0, h.start + h.old.length + i, 0));
      }
      editor.setDecorations(this.removed, removed);
      editor.setDecorations(this.added, added);
    }
  }
}

/** start 줄부터 count 줄(줄바꿈 포함)을 지우는 범위 — 문서 끝이면 앞 줄의 줄바꿈을 지운다 */
function lineBlock(doc: vscode.TextDocument, start: number, count: number): vscode.Range {
  const endLine = start + count;
  if (endLine < doc.lineCount) return new vscode.Range(start, 0, endLine, 0);
  if (start === 0) return new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
  return new vscode.Range(start - 1, doc.lineAt(start - 1).text.length, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length);
}
