/**
 * 채팅에 붙일 맥락 고르기(UI 2단계): 파일·열린 파일·선택 영역·진단·작업 사본 변경.
 * 확장은 위치만 보낸다 — 내용은 코어가 read_file 규칙(.agentignore·프로젝트 밖 제외)으로 다시 읽는다.
 */
import path from "node:path";
import * as vscode from "vscode";
import type { AttachmentChip } from "../model/chat-state.js";

export type ChipInput = Omit<AttachmentChip, "id">;

/** 폴더 기준 상대 경로('/' 구분). 폴더 밖이면 undefined */
export function relativeTo(folder: vscode.WorkspaceFolder, uri: vscode.Uri): string | undefined {
  if (uri.scheme !== "file") return undefined;
  const rel = path.relative(folder.uri.fsPath, uri.fsPath);
  if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
  return rel.split(path.sep).join("/");
}

export function fileChip(folder: vscode.WorkspaceFolder, uri: vscode.Uri): ChipInput | undefined {
  const rel = relativeTo(folder, uri);
  if (rel === undefined) return undefined;
  return { label: path.posix.basename(rel), detail: rel, param: { kind: "file", path: rel } };
}

/** 편집기의 선택 영역(비었으면 undefined). 줄 단위로 보낸다 */
export function selectionChip(folder: vscode.WorkspaceFolder, editor: vscode.TextEditor | undefined): ChipInput | undefined {
  if (editor === undefined || editor.selection.isEmpty) return undefined;
  const rel = relativeTo(folder, editor.document.uri);
  if (rel === undefined) return undefined;
  const s = editor.selection;
  const start = s.start.line + 1;
  // 다음 줄 맨 앞에서 끝난 선택은 그 줄을 넣지 않는다
  const end = s.end.character === 0 && s.end.line > s.start.line ? s.end.line : s.end.line + 1;
  return { label: `${path.posix.basename(rel)}:${start}-${end}`, detail: `${rel} ${start}–${end}줄`, param: { kind: "selection", path: rel, startLine: start, endLine: end } };
}

const SEVERITY = ["error", "warning", "info", "hint"] as const;

/** 이 폴더 파일들의 오류·경고(최대 100개) */
export function diagnosticsChip(folder: vscode.WorkspaceFolder): ChipInput | undefined {
  const items: Array<{ path: string; line: number; severity: string; message: string }> = [];
  for (const [uri, list] of vscode.languages.getDiagnostics()) {
    const rel = relativeTo(folder, uri);
    if (rel === undefined) continue;
    for (const d of list) {
      if (d.severity > vscode.DiagnosticSeverity.Warning) continue;
      items.push({ path: rel, line: d.range.start.line + 1, severity: SEVERITY[d.severity] ?? "error", message: d.message });
      if (items.length >= 100) break;
    }
    if (items.length >= 100) break;
  }
  if (items.length === 0) return undefined;
  const errors = items.filter((i) => i.severity === "error").length;
  return { label: `문제 ${items.length}개`, detail: `오류 ${errors} · 경고 ${items.length - errors}`, param: { kind: "diagnostics", items } };
}

export const DIFF_CHIP: ChipInput = { label: "변경 내용", detail: "형상 관리(Git·SVN) 작업 사본의 diff", param: { kind: "diff" } };

type Kind = "file" | "open" | "selection" | "problems" | "diff";

/** @ 또는 단추: 무엇을 붙일지 고른다 */
export async function pickContext(folder: vscode.WorkspaceFolder): Promise<ChipInput[]> {
  const items: Array<vscode.QuickPickItem & { what: Kind }> = [
    { label: "$(file) 파일…", description: "프로젝트에서 찾아 고른다", what: "file" },
    { label: "$(files) 열린 파일", description: "편집기 탭에 열린 이 폴더의 파일", what: "open" },
    { label: "$(selection) 선택 영역", description: "활성 편집기에서 고른 줄", what: "selection" },
    { label: "$(warning) 문제", description: "이 폴더의 오류·경고(편집기 진단)", what: "problems" },
    { label: "$(git-compare) 변경 내용", description: "작업 사본 diff", what: "diff" },
  ];
  const chosen = await vscode.window.showQuickPick(items, { title: "CodeAgent: 맥락 붙이기", placeHolder: ".agentignore 대상·프로젝트 밖 파일은 코어가 빼고 보냅니다" });
  if (chosen === undefined) return [];
  switch (chosen.what) {
    case "file": {
      const uris = await vscode.workspace.findFiles(new vscode.RelativePattern(folder, "**/*"), "**/{node_modules,.git,.svn,dist,out,target,build}/**", 5000);
      const picks = uris
        .map((u) => relativeTo(folder, u))
        .filter((r): r is string => r !== undefined)
        .sort()
        .map((rel) => ({ label: path.posix.basename(rel), description: rel, rel }));
      const files = await vscode.window.showQuickPick(picks, { title: "붙일 파일", canPickMany: true, matchOnDescription: true });
      return (files ?? []).map((f) => ({ label: f.label, detail: f.rel, param: { kind: "file", path: f.rel } }));
    }
    case "open": {
      const chips: ChipInput[] = [];
      for (const group of vscode.window.tabGroups.all) {
        for (const tab of group.tabs) {
          const input = tab.input;
          if (input instanceof vscode.TabInputText) {
            const chip = fileChip(folder, input.uri);
            if (chip !== undefined && !chips.some((c) => c.detail === chip.detail)) chips.push(chip);
          }
        }
      }
      if (chips.length === 0) void vscode.window.showInformationMessage("CodeAgent: 이 폴더의 파일이 편집기에 열려 있지 않습니다.");
      return chips;
    }
    case "selection": {
      const chip = selectionChip(folder, vscode.window.activeTextEditor);
      if (chip === undefined) void vscode.window.showInformationMessage("CodeAgent: 이 폴더 파일의 편집기에서 줄을 고른 뒤 붙이세요.");
      return chip === undefined ? [] : [chip];
    }
    case "problems": {
      const chip = diagnosticsChip(folder);
      if (chip === undefined) void vscode.window.showInformationMessage("CodeAgent: 이 폴더에 오류·경고가 없습니다.");
      return chip === undefined ? [] : [chip];
    }
    case "diff":
      return [DIFF_CHIP];
  }
}
