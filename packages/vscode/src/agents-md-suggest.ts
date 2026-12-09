/**
 * 폴더를 처음 열 때 AGENTS.md 가 없으면 초안 만들기를 한 번 권한다(PRD 3장 2번·7.5, CLI `run` 의 권유와 같은 규칙).
 * 자동으로 만들지 않는다 — 사용자가 "초안 만들기"를 고르면 코어 `agentsMd/init` 이 파일마다 diff 승인을 받는다.
 * 신뢰하지 않은 폴더(읽기 전용)에서는 묻지 않고, 한 번 물은 폴더는 다시 묻지 않는다(답하지 않고 닫아도).
 */
import * as vscode from "vscode";

export const SUGGESTED_KEY = "codeagent.agentsMdSuggested";
export const CREATE = "초안 만들기";
export const LATER = "나중에(명령 팔레트)";

export type Ask = (message: string, ...items: string[]) => PromiseLike<string | undefined>;

export type SuggestResult = "created" | "declined" | "skipped";

export async function suggestAgentsMd(
  context: vscode.ExtensionContext,
  folder: vscode.WorkspaceFolder,
  create: () => Promise<void>,
  ask: Ask = (message, ...items) => vscode.window.showInformationMessage(message, ...items),
): Promise<SuggestResult> {
  if (!vscode.workspace.isTrusted || folder.uri.scheme !== "file") return "skipped";
  const asked = context.globalState.get<string[]>(SUGGESTED_KEY, []);
  const key = folder.uri.toString();
  if (asked.includes(key)) return "skipped";
  try {
    await vscode.workspace.fs.stat(vscode.Uri.joinPath(folder.uri, "AGENTS.md"));
    return "skipped";
  } catch {
    // 없다 — 권한다
  }
  await context.globalState.update(SUGGESTED_KEY, [...asked, key]);
  const choice = await ask(
    `CodeAgent: ${folder.name} 에 AGENTS.md(프로젝트 규칙)가 없습니다. 언어별 템플릿과 저장소의 빌드·테스트 명령으로 초안을 만들까요? 파일마다 diff 를 보여 주고 승인을 받습니다(한 번만 묻습니다).`,
    CREATE,
    LATER,
  );
  if (choice !== CREATE) return "declined";
  await create();
  return "created";
}
