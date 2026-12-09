/**
 * diff 승인 화면(3단계 계획 M20): 파일 도구 승인은 가상 문서 두 개(지금 ↔ 제안)를 vscode.diff 로 열고,
 * 편집기 제목 표시줄·알림의 승인/거절 단추로 답한다. 흐름(확인 창·거절 이유·닫기)은 model/approval-flow.ts.
 *
 * 왼쪽도 실제 파일이 아니라 코어가 읽은 내용이다 — CP949·UTF-16 파일을 VS Code 가 다른 인코딩으로 열면
 * 승인 화면의 diff 가 실제 변경과 달라 보인다. 코어가 인코딩을 풀어 LF 로 맞춘 글을 그대로 보여 준다.
 */
import type { ApprovalRequest } from "@codeagent/protocol";
import * as vscode from "vscode";
import type { ApprovalUi, ChatView } from "./chat-view.js";
import { dirtyIn } from "./host/editor.js";
import { ApprovalFlow, type ApprovalPorts, type FileApproval } from "./model/approval-flow.js";
import { PROPOSED_SCHEME, type VirtualDocs } from "./virtual-docs.js";

export const APPROVE_COMMAND = "codeagent.approveProposal";
export const REJECT_COMMAND = "codeagent.rejectProposal";

class VscodePorts implements ApprovalPorts {
  /** 오른쪽 문서 URI → 왼쪽 문서 URI */
  private readonly pairs = new Map<string, vscode.Uri>();

  constructor(
    private readonly docs: VirtualDocs,
    private readonly flowRef: { flow?: ApprovalFlow },
  ) {}

  async openDiff(
    _folderKey: string,
    d: { key: string; path: string; before: string; after: string; title: string },
    ready?: (documentId: string) => void,
  ): Promise<string> {
    const left = this.docs.put(PROPOSED_SCHEME, `${d.key}-before`, d.path, d.before);
    const right = this.docs.put(PROPOSED_SCHEME, `${d.key}-after`, d.path, d.after);
    this.pairs.set(right.toString(), left);
    ready?.(right.toString());
    await vscode.commands.executeCommand("vscode.diff", left, right, d.title, { preview: true });
    return right.toString();
  }

  closeDiff(documentId: string): void {
    const left = this.pairs.get(documentId);
    this.pairs.delete(documentId);
    const tabs = vscode.window.tabGroups.all
      .flatMap((g) => g.tabs)
      .filter((t) => t.input instanceof vscode.TabInputTextDiff && t.input.modified.toString() === documentId);
    if (tabs.length > 0) void vscode.window.tabGroups.close(tabs);
    this.docs.drop(vscode.Uri.parse(documentId));
    if (left !== undefined) this.docs.drop(left);
  }

  notify(folderKey: string, request: FileApproval): void {
    const what = request.proposal.created ? "새 파일" : "파일 수정";
    void vscode.window.showInformationMessage(`CodeAgent: ${what} 승인 요청 — ${request.proposal.path}`, "승인", "거절", "diff 보기").then((choice) => {
      const flow = this.flowRef.flow;
      if (flow === undefined || choice === undefined) return;
      if (choice === "승인") void flow.approve(request.id, folderKey);
      else if (choice === "거절") void flow.reject(request.id, folderKey);
      else void flow.show(request.id, folderKey);
    });
  }

  async confirm(message: string, detail: string): Promise<boolean> {
    return (await vscode.window.showWarningMessage(message, { modal: true, detail }, "실행")) === "실행";
  }

  askReason(target: string): Promise<string | undefined> {
    return Promise.resolve(
      vscode.window.showInputBox({
        title: `거절 — ${target}`,
        prompt: "거절 이유(모델에게 전달됩니다). 비워 두면 이유 없이 거절합니다. Esc 는 거절하지 않고 닫습니다.",
        ignoreFocusOut: true,
      }),
    );
  }
}

export class DiffApprovals implements ApprovalUi, vscode.Disposable {
  readonly flow: ApprovalFlow;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly chat: ChatView,
    docs: VirtualDocs,
  ) {
    const ref: { flow?: ApprovalFlow } = {};
    this.flow = new ApprovalFlow(new VscodePorts(docs, ref), (id, answer, folderKey) => chat.answer(id, answer, folderKey));
    ref.flow = this.flow;
    this.disposables.push(
      vscode.commands.registerCommand(APPROVE_COMMAND, (uri?: vscode.Uri) => this.fromEditor(uri, "approve")),
      vscode.commands.registerCommand(REJECT_COMMAND, (uri?: vscode.Uri) => this.fromEditor(uri, "reject")),
    );
  }

  private async fromEditor(uri: vscode.Uri | undefined, action: "approve" | "reject"): Promise<void> {
    const target = uri ?? vscode.window.activeTextEditor?.document.uri;
    const found = target === undefined ? undefined : this.flow.forDocument(target.toString());
    if (found === undefined) {
      void vscode.window.showInformationMessage("CodeAgent: 이미 답했거나 거둬진 승인 요청입니다.");
      return;
    }
    if (action === "approve") await this.flow.approve(found.id, found.folderKey);
    else await this.flow.reject(found.id, found.folderKey);
  }

  opened(folder: vscode.WorkspaceFolder, request: ApprovalRequest): void {
    void this.flow.opened(folder.uri.toString(), request).catch((error: unknown) => {
      void vscode.window.showErrorMessage(`CodeAgent: diff 편집기를 열지 못했습니다 — ${error instanceof Error ? error.message : String(error)}`);
    });
  }

  closed(id: string, folder?: vscode.WorkspaceFolder): void {
    this.flow.closed(id, folder?.uri.toString());
  }

  show(folder: vscode.WorkspaceFolder, request: ApprovalRequest): void {
    void this.flow.show(request.id, folder.uri.toString());
  }

  /** 셸 명령 승인 카드의 "저장하지 않은 파일 N개" 경고(M23 — 명령이 바꿀 파일은 미리 알 수 없다) */
  dirtyCount(folder: vscode.WorkspaceFolder): number {
    return dirtyIn(folder).length;
  }

  confirmApprove(folder: vscode.WorkspaceFolder, id: string): Promise<boolean> {
    return this.flow.confirmApprove(id, folder.uri.toString());
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}
