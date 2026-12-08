/**
 * 읽기 전용 가상 문서(diff 편집기의 한쪽): 체크포인트에 있던 내용, 승인 전 제안 내용.
 */
import * as vscode from "vscode";

export const CHECKPOINT_SCHEME = "codeagent-checkpoint";
export const PROPOSED_SCHEME = "codeagent-proposed";

export class VirtualDocs implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly contents = new Map<string, string>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;
  private readonly registrations: vscode.Disposable[];

  constructor() {
    this.registrations = [
      vscode.workspace.registerTextDocumentContentProvider(CHECKPOINT_SCHEME, this),
      vscode.workspace.registerTextDocumentContentProvider(PROPOSED_SCHEME, this),
    ];
  }

  /** scheme:/<label>/<상대 경로>?<key> 로 문서를 만든다(경로 확장자로 언어가 정해진다) */
  put(scheme: string, key: string, relPath: string, content: string): vscode.Uri {
    const uri = vscode.Uri.from({ scheme, path: `/${relPath.replace(/\\/g, "/")}`, query: key });
    this.contents.set(uri.toString(), content);
    this.emitter.fire(uri);
    return uri;
  }

  drop(uri: vscode.Uri): void {
    this.contents.delete(uri.toString());
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.toString()) ?? "";
  }

  dispose(): void {
    for (const r of this.registrations) r.dispose();
    this.emitter.dispose();
    this.contents.clear();
  }
}
