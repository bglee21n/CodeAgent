/**
 * 확장 시험(3단계 M24) — 실제 VS Code 의 확장 호스트 안에서 돈다. scripts/test-vscode.mjs 가 띄운다.
 * 가짜 모델(런처가 띄운 HTTP 서버)로 작업 하나: 활성화 → 코어 시작 → 채팅 이벤트 → diff 승인 → 되돌리기,
 * 그리고 SecretStorage·저장하지 않은 파일 수·설정 화면 명령.
 */
const vscode = require("vscode");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

async function waitFor(what, check, ms = 30000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`기다렸지만 오지 않음: ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function step(name, body) {
  const started = Date.now();
  try {
    await body();
    console.log(`  ✓ ${name} (${Date.now() - started} ms)`);
  } catch (error) {
    console.log(`  × ${name}`);
    throw error;
  }
}

/**
 * 실제 모델(--real): 로컬 Ollama 로 작은 버그 하나. 파일 수정은 diff 편집기의 ✓ 명령으로 승인하고,
 * 그 밖의 명령 승인은 이유를 붙여 거절한다(검증 명령은 자동). 모델 답이 달라도 되는 것만 본다.
 */
async function runReal(folder) {
  const ext = vscode.extensions.getExtension("codeagent.codeagent-vscode");
  const api = await ext.activate();
  const file = path.join(folder.uri.fsPath, "calc.js");
  const v = api.chat.viewFor(folder);
  let result;
  await step("코어 시작", async () => {
    const core = await api.chat.ensureCore(v);
    console.log(`    모델 ${core.info.settings.defaultModel}, 모드 ${core.info.selection.mode ?? core.info.settings.defaultMode}`);
  });
  await step("실제 모델로 작업: diff 승인 → 검증 → 완료", async () => {
    const done = api.chat.waitFinished(folder);
    const goal = "calc.js 의 add 함수가 두 수를 빼고 있다. 더하도록 고쳐라. npm test 가 통과해야 한다.";
    assert.ok(await api.chat.startTask(goal, folder), "작업을 시작하지 못했습니다");
    let settled = false;
    let approvedDiffs = 0;
    let rejected = 0;
    done.then(() => (settled = true));
    const end = Date.now() + 300000;
    while (!settled) {
      if (Date.now() > end) throw new Error("5분 안에 끝나지 않았습니다");
      const doc = vscode.window.activeTextEditor?.document;
      if (doc?.uri.scheme === "codeagent-proposed" && api.approvals.flow.forDocument(doc.uri.toString()) !== undefined) {
        await vscode.commands.executeCommand("codeagent.approveProposal", doc.uri);
        approvedDiffs++;
      } else {
        for (const e of v.state.snapshot().entries) {
          if (e.kind === "approval" && e.state === "pending" && e.tool !== "edit_file" && e.tool !== "write_file") {
            api.chat.answer(e.id, { approved: false, feedback: "이 시험에서는 그 명령을 쓰지 말고 파일만 고쳐라" }, folder.uri.toString());
            rejected++;
          }
        }
      }
      await new Promise((r) => setTimeout(r, 200));
    }
    result = (await done).result;
    const entries = v.state.snapshot().entries;
    const kinds = entries.map((e) => e.kind);
    console.log(`    상태 ${result?.status}, ${result?.steps}단계, diff 승인 ${approvedDiffs}회, 명령 거절 ${rejected}회, 검증 ${kinds.filter((k) => k === "verify").length}회`);
    console.log(`    요약: ${String(result?.summary ?? "").split("\n")[0].slice(0, 160)}`);
    assert.equal(result?.status, "done", JSON.stringify(result));
    assert.ok(approvedDiffs >= 1, "diff 승인이 한 번도 없었습니다");
    assert.match(fs.readFileSync(file, "utf8"), /a\s*\+\s*b/);
  });
  await step("되돌리기", async () => {
    await api.chat.sessionsFor(folder).current().checkpointRestore(result.startCheckpoint);
    assert.match(fs.readFileSync(file, "utf8"), /a\s*-\s*b/);
  });
}

exports.run = async function run() {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (process.env.CODEAGENT_E2E_REAL === "1") return runReal(folder);
  assert.ok(folder, "워크스페이스 폴더가 없습니다");
  const file = path.join(folder.uri.fsPath, "a.txt");
  let api;
  let finished;

  await step("활성화", async () => {
    const ext = vscode.extensions.getExtension("codeagent.codeagent-vscode");
    assert.ok(ext, "확장을 찾지 못했습니다");
    api = await ext.activate();
    assert.ok(api.chat && api.approvals && api.secrets && api.settings);
  });

  await step("코어 시작(Code.exe 를 Node 로)", async () => {
    const started = Date.now();
    const core = await api.chat.ensureCore(api.chat.viewFor(folder));
    assert.equal(core.info.trusted, true);
    assert.equal(core.info.selection.mode ?? core.info.settings.defaultMode, "approve");
    assert.deepEqual(core.info.settings.allowedModes, ["approve", "auto"]);
    console.log(`    코어 initialize ${Date.now() - started} ms`);
  });

  await step("작업: 채팅 이벤트 → diff 승인 → 완료", async () => {
    const done = api.chat.waitFinished(folder);
    const taskId = await api.chat.startTask("a.txt 의 hello 를 hi 로", folder);
    assert.ok(taskId, "작업을 시작하지 못했습니다");
    // diff 편집기(오른쪽 = 제안)가 열린다 — 편집기 제목 표시줄 ✓ 단추와 같은 명령으로 승인
    const proposed = await waitFor("diff 승인 편집기", () => {
      const doc = vscode.window.activeTextEditor?.document;
      return doc?.uri.scheme === "codeagent-proposed" ? doc : undefined;
    });
    assert.match(proposed.getText(), /^hi/);
    assert.equal(fs.readFileSync(file, "utf8"), "hello\n", "승인 전에 쓰면 안 됩니다");
    await vscode.commands.executeCommand("codeagent.approveProposal", proposed.uri);
    finished = await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error("작업이 60초 안에 끝나지 않았습니다(승인이 전달되지 않았을 수 있음)")), 60000))]);
    assert.equal(finished.result?.status, "done", JSON.stringify(finished));
    assert.equal(fs.readFileSync(file, "utf8"), "hi\n");
    const kinds = api.chat.viewFor(folder).state.snapshot().entries.map((e) => e.kind);
    for (const k of ["goal", "plan", "approval", "tool", "summary"]) assert.ok(kinds.includes(k), `채팅에 ${k} 항목이 없습니다: ${kinds.join(",")}`);
  });

  await step("되돌리기(작업 시작 체크포인트)", async () => {
    const core = api.chat.sessionsFor(folder).current();
    await core.checkpointRestore(finished.result.startCheckpoint);
    assert.equal(fs.readFileSync(file, "utf8"), "hello\n");
  });

  await step("LSP 도구(4단계 M27): 진단·정의·참조·편집 뒤 진단(내장 TypeScript)", async () => {
    // 내장 TypeScript 는 탭에 열린 파일만 진단한다 — 사용자가 열어 둔 것처럼 bad.ts·lib.ts 를 탭으로 연다(main.ts 는 열지 않는다)
    for (const rel of ["src/bad.ts", "src/lib.ts"]) {
      await vscode.window.showTextDocument(vscode.Uri.file(path.join(folder.uri.fsPath, rel)), { preview: false });
    }
    const done = api.chat.waitFinished(folder);
    const started = Date.now();
    assert.ok(await api.chat.startTask("[lsp] 진단과 정의·참조를 확인하라", folder), "작업을 시작하지 못했습니다");
    const proposed = await waitFor(
      "src/lib.ts diff 승인 편집기",
      () => {
        const doc = vscode.window.activeTextEditor?.document;
        return doc?.uri.scheme === "codeagent-proposed" ? doc : undefined;
      },
      90000,
    );
    await vscode.commands.executeCommand("codeagent.approveProposal", proposed.uri);
    const lspDone = await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error("LSP 작업이 90초 안에 끝나지 않았습니다")), 90000))]);
    assert.equal(lspDone.result?.status, "done", JSON.stringify(lspDone));
    const tools = api.chat.viewFor(folder).state.snapshot().entries.filter((e) => e.kind === "tool");
    const out = (name) => {
      const entry = [...tools].reverse().find((e) => e.tool === name);
      assert.ok(entry, `${name} 호출이 없습니다`);
      assert.equal(entry.grade, name === "edit_file" ? "write" : "read");
      return entry.output;
    };
    const diag = out("diagnostics");
    const def = out("find_definition");
    const refs = out("find_references");
    const edit = out("edit_file");
    console.log(`    ${Date.now() - started} ms`);
    for (const [name, text] of [["diagnostics", diag], ["find_definition", def], ["find_references", refs], ["edit_file", edit]]) {
      console.log(`    ${name}: ${text.replace(/\n/g, " ⏎ ").slice(-360)}`);
    }
    assert.match(diag, /src\/bad\.ts: 오류 1/);
    assert.match(diag, /src\/main\.ts: 진단을 받지 못했다.*탭에 열려 있지 않다/);
    assert.match(diag, /\[error\] .*number/);
    assert.match(def, /src\/lib\.ts:1:17/);
    assert.match(refs, /src\/main\.ts:2:/);
    assert.match(refs, /src\/main\.ts:3:/);
    assert.doesNotMatch(def + refs, /[A-Za-z]:[\\/]/, "절대 경로가 나가면 안 됩니다");
    assert.match(edit, /\[편집 뒤 진단/);
    assert.match(edit, /src\/lib\.ts 에 새 오류/);
  });

  await step("저장하지 않은 편집기 파일 수(셸 명령 승인 카드 경고)", async () => {
    const doc = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((b) => b.insert(new vscode.Position(0, 0), "x"));
    assert.equal(api.approvals.dirtyCount(folder), 1);
    await vscode.commands.executeCommand("workbench.action.files.revert");
    assert.equal(api.approvals.dirtyCount(folder), 0);
  });

  await step("SecretStorage 에만 토큰", async () => {
    await api.secrets.store("e2e-token", "tok-e2e-1234567890");
    assert.equal(await api.secrets.has("e2e-token"), true);
    await api.secrets.remove("e2e-token");
    assert.equal(await api.secrets.has("e2e-token"), false);
  });

  await step("설정 화면 열기", async () => {
    await vscode.commands.executeCommand("codeagent.openSettings");
    await waitFor("설정 패널", () => vscode.window.tabGroups.all.flatMap((g) => g.tabs).some((t) => t.label.includes("설정")));
  });
};
