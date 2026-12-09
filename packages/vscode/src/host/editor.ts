/**
 * 사용자 동시 편집(3단계 M23, PRD 7.7): 코어가 파일을 쓰기 직전 묻는 editor/dirtyFiles·editor/confirmOverwrite 에 답한다.
 * 답은 "저장 후 진행" / "에이전트 수정 취소" 둘뿐 — 저장하지 않은 내용을 덮어쓰는 선택지는 두지 않는다.
 * 에이전트가 쓴 뒤 열린 편집기는 VS Code 가 디스크 변경을 다시 읽으므로 확장은 따로 하지 않는다.
 */
import type {
  EditorConfirmOverwriteParams,
  EditorConfirmOverwriteResult,
  EditorDirtyFilesParams,
  EditorDirtyFilesResult,
} from "@codeagent/protocol";
import * as vscode from "vscode";
import type { CancellationToken } from "vscode-jsonrpc/node";
import { CANCEL_AGENT_EDIT, dirtyAmong, overwriteMessage, relativeTo, SAVE_AND_CONTINUE } from "../model/dirty-files.js";

const caseInsensitive = process.platform === "win32";

/** 폴더 안 저장하지 않은 파일(상대 경로) */
export function dirtyIn(folder: vscode.WorkspaceFolder): { rel: string; doc: vscode.TextDocument }[] {
  return vscode.workspace.textDocuments.flatMap((doc) => {
    if (!doc.isDirty || doc.uri.scheme !== "file") return [];
    const rel = relativeTo(folder.uri.fsPath, doc.uri.fsPath, caseInsensitive);
    return rel === undefined ? [] : [{ rel, doc }];
  });
}

export function dirtyFiles(folder: vscode.WorkspaceFolder, params: EditorDirtyFilesParams): Promise<EditorDirtyFilesResult> {
  return Promise.resolve({ dirty: dirtyAmong(params.paths, dirtyIn(folder).map((d) => d.rel), caseInsensitive) });
}

export async function confirmOverwrite(
  folder: vscode.WorkspaceFolder,
  params: EditorConfirmOverwriteParams,
  token: CancellationToken,
): Promise<EditorConfirmOverwriteResult> {
  const cancelled = new Promise<undefined>((resolve) => token.onCancellationRequested(() => resolve(undefined)));
  const choice = await Promise.race([
    vscode.window.showWarningMessage(overwriteMessage(params.paths), { modal: false }, SAVE_AND_CONTINUE, CANCEL_AGENT_EDIT),
    cancelled,
  ]);
  if (choice !== SAVE_AND_CONTINUE) return { choice: "cancel" };
  const targets = new Set(params.paths.map((p) => (caseInsensitive ? p.toLowerCase() : p)));
  for (const { rel, doc } of dirtyIn(folder)) {
    if (targets.has(caseInsensitive ? rel.toLowerCase() : rel) && !(await doc.save())) return { choice: "cancel" };
  }
  return { choice: "saved" };
}
