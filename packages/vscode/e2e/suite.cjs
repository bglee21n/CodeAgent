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
  /** 작업 하나: diff 는 승인, 그 밖의 명령 승인은 거절하며 끝까지 */
  const runApproving = async (goal) => {
    const done = api.chat.waitFinished(folder);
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
    const finished = (await done).result;
    const verifies = v.state.snapshot().entries.filter((e) => e.kind === "verify");
    console.log(`    상태 ${finished?.status}, ${finished?.steps}단계, diff 승인 ${approvedDiffs}회, 명령 거절 ${rejected}회, 검증 ${verifies.length}회`);
    console.log(`    요약: ${String(finished?.summary ?? "").split("\n")[0].slice(0, 160)}`);
    assert.equal(finished?.status, "done", JSON.stringify(finished));
    assert.ok(approvedDiffs >= 1, "diff 승인이 한 번도 없었습니다");
    return { result: finished, verifies };
  };
  await step("실제 모델로 작업: diff 승인 → 검증 → 완료", async () => {
    ({ result } = await runApproving("calc.js 의 add 함수가 두 수를 빼고 있다. 더하도록 고쳐라. npm test 가 통과해야 한다."));
    assert.match(fs.readFileSync(file, "utf8"), /a\s*\+\s*b/);
  });
  await step("되돌리기", async () => {
    await api.chat.sessionsFor(folder).current().checkpointRestore(result.startCheckpoint);
    assert.match(fs.readFileSync(file, "utf8"), /a\s*-\s*b/);
  });
  await step("실제 모델로 넥사크로 화면(4단계 M31): diff 승인 → 넥사크로 린트 검증", async () => {
    const xfdl = path.join(folder.uri.fsPath, "ui", "Base", "EmpList.xfdl");
    const { verifies } = await runApproving('ui/Base/EmpList.xfdl 화면에서 btn_search 단추의 글자를 "조회" 에서 "검색" 으로 바꿔라. 다른 부분은 바꾸지 마라.');
    assert.match(fs.readFileSync(xfdl, "utf8"), /id="btn_search"[^>]*text="검색"/);
    assert.ok(verifies.some((e) => e.command === "nexacro-lint"), `넥사크로 린트 검증이 없습니다: ${JSON.stringify(verifies.map((e) => e.command))}`);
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

  await step("코어 시작(Code.exe 를 Node 로) — 채팅 화면을 열면 저절로", async () => {
    const started = Date.now();
    const v = api.chat.viewFor(folder);
    assert.equal(v.core, "stopped");
    await vscode.commands.executeCommand("codeagent.chat.focus");
    while (v.core !== "ready") {
      if (v.core === "error") throw new Error(`코어 오류: ${v.coreError}`);
      if (Date.now() - started > 30000) throw new Error(`채팅 화면을 열어도 코어가 뜨지 않았습니다(${v.core})`);
      await new Promise((r) => setTimeout(r, 50));
    }
    const core = await api.chat.ensureCore(v);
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

  await step("AGENTS.md 없는 폴더를 처음 열면 초안 만들기를 한 번 권한다(PRD 3장 2번)", async () => {
    const asked = [];
    const ask = (message, ...items) => {
      asked.push({ message, items });
      return Promise.resolve(undefined);
    };
    assert.equal(await api.suggestAgentsMd(folder, ask), "declined");
    assert.equal(asked.length, 1);
    assert.match(asked[0].message, /AGENTS\.md/);
    assert.ok(asked[0].items.includes("초안 만들기"), JSON.stringify(asked[0].items));
    // 닫아도 다시 묻지 않는다
    assert.equal(await api.suggestAgentsMd(folder, ask), "skipped");
    assert.equal(asked.length, 1);
  });

  await step("규칙 후보 카드(4단계 M30): 작업 뒤 후보 → 반영 → diff 승인 → AGENTS.md", async () => {
    const agentsMd = path.join(folder.uri.fsPath, "AGENTS.md");
    assert.equal(fs.existsSync(agentsMd), false);
    const done = api.chat.waitFinished(folder);
    assert.ok(await api.chat.startTask("[rule] a.txt 를 읽어라. 앞으로 커밋 메시지는 한국어로 쓴다.", folder), "작업을 시작하지 못했습니다");
    const ruleDone = await Promise.race([done, new Promise((_, reject) => setTimeout(() => reject(new Error("규칙 작업이 60초 안에 끝나지 않았습니다")), 60000))]);
    assert.equal(ruleDone.result?.status, "done", JSON.stringify(ruleDone));
    const v = api.chat.viewFor(folder);
    // 후보는 task/finished 다음에 rule_candidates 이벤트로 온다
    const card = await waitFor("규칙 후보 카드", () => v.state.snapshot().entries.find((e) => e.kind === "rules"));
    assert.equal(card.items.length, 1, JSON.stringify(card));
    const item = card.items[0];
    assert.equal(item.rule, "커밋 메시지는 한국어로 쓴다");
    assert.equal(item.file, "AGENTS.md");
    assert.equal(item.newFile, true);
    assert.equal(item.state, "pending");
    // 카드의 "반영" 단추와 같은 메시지
    const applying = api.chat.onMessage({ type: "ruleApply", entry: card.id, candidate: item.id });
    const proposed = await waitFor("AGENTS.md diff 승인 편집기", () => {
      const doc = vscode.window.activeTextEditor?.document;
      return doc?.uri.scheme === "codeagent-proposed" ? doc : undefined;
    });
    assert.match(proposed.getText(), /- 커밋 메시지는 한국어로 쓴다/);
    assert.equal(fs.existsSync(agentsMd), false, "승인 전에 쓰면 안 됩니다");
    const approval = v.state.snapshot().entries.find((e) => e.kind === "approval" && e.tool === "write_file");
    assert.equal(approval?.grade, "write_protected", JSON.stringify(approval));
    await vscode.commands.executeCommand("codeagent.approveProposal", proposed.uri);
    await applying;
    const after = v.state.snapshot().entries.find((e) => e.id === card.id).items[0];
    assert.equal(after.state, "applied", JSON.stringify(after));
    assert.ok(after.checkpoint, "반영 전 체크포인트가 카드에 없습니다");
    assert.match(fs.readFileSync(agentsMd, "utf8"), /^## .+\n\n- 커밋 메시지는 한국어로 쓴다\n$/);
    // 카드의 "반영 전으로 되돌리기"가 쓰는 체크포인트(확인 창은 건너뛰고 같은 코어 요청)
    await api.chat.sessionsFor(folder).current().checkpointRestore(after.checkpoint);
    assert.equal(fs.existsSync(agentsMd), false, "되돌린 뒤에도 AGENTS.md 가 남았습니다");
  });

  await step("저장하지 않은 편집기 파일 수(셸 명령 승인 카드 경고)", async () => {
    const doc = await vscode.workspace.openTextDocument(file);
    const editor = await vscode.window.showTextDocument(doc);
    await editor.edit((b) => b.insert(new vscode.Position(0, 0), "x"));
    assert.equal(api.approvals.dirtyCount(folder), 1);
    await vscode.commands.executeCommand("workbench.action.files.revert");
    assert.equal(api.approvals.dirtyCount(folder), 0);
  });

  await step("인라인 편집(UI 채팅 3단계): 고른 줄 → 제안 묶음 2곳 → 하나 받기·하나 버리기", async () => {
    const target = path.join(folder.uri.fsPath, "inline.txt");
    const doc = await vscode.workspace.openTextDocument(target);
    const editor = await vscode.window.showTextDocument(doc);
    editor.selection = new vscode.Selection(0, 0, 4, 0);
    await vscode.commands.executeCommand("codeagent.inlineEdit", "첫 줄과 끝 줄을 대문자로");
    const hunks = await waitFor("인라인 편집 제안", () => (api.inline.pendingHunks.length === 2 ? api.inline.pendingHunks : undefined));
    // 원래 줄 다음에 새 줄이 함께 들어 있다(아직 저장 안 함)
    assert.deepEqual(doc.getText().split(/\r?\n/).slice(0, 6), ["one", "ONE", "two", "three", "four", "FOUR"]);
    assert.equal(fs.readFileSync(target, "utf8").split(/\r?\n/)[0], "one");
    const lenses = api.inline.provideCodeLenses(doc);
    assert.ok(lenses.some((l) => l.command?.title === "✓ 받기"), "CodeLens 가 없습니다");
    await vscode.commands.executeCommand("codeagent.inlineAccept", hunks[0].id);
    await vscode.commands.executeCommand("codeagent.inlineReject", hunks[1].id);
    assert.equal(api.inline.pendingHunks.length, 0);
    assert.deepEqual(doc.getText().split(/\r?\n/).slice(0, 4), ["ONE", "two", "three", "four"]);
    await vscode.commands.executeCommand("workbench.action.files.revert");
  });

  await step("연결 확인·사용량(UI 설정 2단계)", async () => {
    const core = api.chat.sessionsFor(folder).current();
    const check = await core.request("model/check", { id: "local-gemma" });
    assert.equal(check.ok, true, JSON.stringify(check));
    const usage = await core.request("usage/summary", {});
    assert.ok(usage.all.calls >= 1, JSON.stringify(usage.all));
  });

  await step("화면 표시·AGENTS.md 상태(UI 설정 3단계)", async () => {
    await api.chat.setDisplay({ fontSize: "large", wrapCode: true, reasoningOpen: true });
    assert.deepEqual(api.chat.display, { fontSize: "large", wrapCode: true, reasoningOpen: true });
    await api.chat.setDisplay({ fontSize: "normal", wrapCode: false, reasoningOpen: false });
    const status = await api.chat.sessionsFor(folder).current().request("project/status", {});
    assert.ok(status.agentsMd.files.some((f) => f.file === "AGENTS.md"), JSON.stringify(status.agentsMd));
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

  await step("설정 화면의 4단계 항목: 도구·MCP 서버·LSP·규칙 후보·넥사크로 패턴", async () => {
    const fields = await waitFor("설정 항목", () => api.settings.described?.fields);
    const field = (key) => {
      const f = fields.find((x) => x.key === key);
      assert.ok(f, `설정 화면에 ${key} 가 없습니다`);
      return f;
    };
    // 사용자 범위에만: 도구 등록·MCP 서버·규칙 자동 반영. 워크스페이스는 끄기·켜고 끄기만
    for (const key of ["tools.registered", "mcp.servers", "agentsMd.autoApplyAdditions", "agentsMd.ruleTriggers", "lsp.waitMs"]) {
      assert.equal(field(key).userEditable, true, key);
      assert.equal(field(key).workspaceEditable, false, key);
    }
    for (const key of ["tools.disabled", "mcp.disabled", "lsp.diagnosticsAfterEdit"]) assert.equal(field(key).workspaceEditable, true, key);
    // UI 설정 1단계: 모든 항목에 한국어 이름·설명
    assert.deepEqual(fields.filter((f) => !f.label || !f.description).map((f) => f.key), []);
    assert.equal(field("routing.plan").label, "계획 모델");
    const patterns = api.settings.templates?.patterns ?? [];
    for (const name of ["transaction", "dataset-loop", "grid-bind"]) assert.ok(patterns.some((p) => p.name === name), `넥사크로 패턴 ${name} 이 없습니다`);
  });
};
