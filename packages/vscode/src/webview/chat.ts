/**
 * 채팅 웹뷰 스크립트(3단계 계획 M19). 확장이 보낸 상태를 그리고 입력만 돌려보낸다 — 상태는 확장에 있다.
 * innerHTML 을 쓰지 않는다(모델 출력·파일 내용을 그대로 그리므로 textContent 로만).
 */
import type { Entry } from "../model/chat-state.js";
import type { FromWebview, ToWebview, ToWebviewCommand } from "../model/messages.js";
import { parseMarkdown, type Block, type Inline } from "../model/markdown.js";

interface VsCodeApi {
  postMessage(message: FromWebview): void;
  getState(): unknown;
  setState(state: unknown): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const send = (m: FromWebview): void => vscode.postMessage(m);

const STATUS: Record<string, string> = { done: "완료", verify_failed: "검증 실패", max_steps: "최대 단계 도달", cancelled: "중지됨", failed: "실패", error: "오류" };
const GRADE: Record<string, string> = { read: "읽기", write: "쓰기", exec: "실행", network: "네트워크", destructive: "되돌릴 수 없음" };
const ACTION: Record<string, string> = { auto: "자동", report: "알림", ask: "승인" };

/** 펼친 항목(다시 그려도 유지) */
const opened = new Set<string>((vscode.getState() as { opened?: string[] } | undefined)?.opened ?? []);
let last: ToWebview | undefined;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (cls !== undefined) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, onClick: () => void, cls = "btn"): HTMLButtonElement {
  const b = el("button", cls, label);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function inlineNodes(nodes: readonly Inline[]): Node[] {
  return nodes.map((n) => {
    switch (n.t) {
      case "text":
        return document.createTextNode(n.v);
      case "code":
        return el("code", "inline", n.v);
      case "bold": {
        const b = el("strong");
        b.append(...inlineNodes(n.c));
        return b;
      }
      case "em": {
        const i = el("em");
        i.append(...inlineNodes(n.c));
        return i;
      }
      case "link": {
        // 주소로 이동하지 않는다(사내망·오프라인) — 주소는 풍선 도움말로만
        const a = el("span", "md-link");
        a.title = n.href;
        a.append(...inlineNodes(n.c));
        return a;
      }
    }
  });
}

function codeBlock(b: Extract<Block, { t: "code" }>): HTMLElement {
  const box = el("div", "codeblock");
  const bar = el("div", "codebar");
  bar.append(el("span", "lang", b.lang === "" ? "코드" : b.lang));
  if (!b.open) bar.append(button("복사", () => send({ type: "copy", text: b.text }), "icon-btn"));
  const pre = el("pre", "code", b.text);
  box.append(bar, pre);
  return box;
}

/** 마크다운(일부)을 DOM 으로 — innerHTML 없이 textContent 로만 */
function markdown(text: string, cls: string): HTMLElement {
  const box = el("div", `md ${cls}`);
  for (const b of parseMarkdown(text)) {
    switch (b.t) {
      case "h": {
        const h = el("div", `md-h h${Math.min(b.level, 4)}`);
        h.append(...inlineNodes(b.c));
        box.append(h);
        break;
      }
      case "p": {
        const p = el("p");
        p.append(...inlineNodes(b.c));
        box.append(p);
        break;
      }
      case "code":
        box.append(codeBlock(b));
        break;
      case "ul":
      case "ol": {
        const list = el(b.t);
        if (b.t === "ol" && b.start !== 1) list.setAttribute("start", String(b.start));
        for (const item of b.items) {
          const li = el("li");
          if (item.depth > 0) li.style.marginLeft = `${item.depth * 1.2}em`;
          li.append(...inlineNodes(item.c));
          list.append(li);
        }
        box.append(list);
        break;
      }
      case "quote": {
        const q = el("blockquote");
        q.append(...inlineNodes(b.c));
        box.append(q);
        break;
      }
      case "hr":
        box.append(el("hr"));
        break;
    }
  }
  return box;
}

/** +/- 줄에 색을 입힌 diff */
function diffBlock(text: string): HTMLElement {
  const pre = el("pre", "diff");
  for (const line of text.split("\n")) {
    const cls = line.startsWith("+++") || line.startsWith("---") ? "meta" : line.startsWith("+") ? "add" : line.startsWith("-") ? "del" : line.startsWith("@@") ? "hunk" : "";
    pre.append(el("span", cls, `${line}\n`));
  }
  return pre;
}

function details(id: string, summary: HTMLElement, body: HTMLElement[]): HTMLElement {
  const d = el("details", "fold");
  d.open = opened.has(id);
  d.addEventListener("toggle", () => {
    if (d.open) opened.add(id);
    else opened.delete(id);
    vscode.setState({ opened: [...opened] });
  });
  const s = el("summary");
  s.append(summary);
  d.append(s, ...body);
  return d;
}

function fileLinks(files: string[], checkpoint: string | undefined): HTMLElement {
  const ul = el("ul", "files");
  for (const f of files) {
    const li = el("li");
    if (checkpoint === undefined) li.textContent = f;
    else {
      const a = el("a", "link", f);
      a.href = "#";
      a.title = "작업 전과 비교";
      a.addEventListener("click", (e) => {
        e.preventDefault();
        send({ type: "openDiff", path: f, checkpoint });
      });
      li.append(a);
    }
    ul.append(li);
  }
  return ul;
}

function renderEntry(e: Entry, readOnly: boolean): HTMLElement {
  switch (e.kind) {
    case "goal":
      return el("div", "goal", e.text);
    case "info":
      return el("div", `info ${e.tone}`, e.text);
    case "plan": {
      const box = el("div", "plan");
      box.append(el("div", "label", "계획"), markdown(e.text, "text"));
      return box;
    }
    case "assistant":
      return markdown(e.text, "assistant");
    case "reasoning":
      return details(e.id, el("span", "muted", "추론"), [el("pre", "out", e.text)]);
    case "tool": {
      const icon = { running: "⋯", ok: "✓", fail: "✗", denied: "⊘", deferred: "↺" }[e.status];
      const head = el("span", `tool ${e.status}`);
      const target = el("span", "target", e.target);
      target.title = e.target;
      head.append(el("span", "icon", icon), el("span", "name", e.tool), target, el("span", `badge ${e.grade}`, `${GRADE[e.grade] ?? e.grade} → ${ACTION[e.action] ?? e.action}`));
      const body: HTMLElement[] = [];
      if (e.note !== undefined) body.push(el("div", "note", e.note));
      if (e.reason !== undefined) body.push(el("div", "note", e.reason));
      if (e.diff !== undefined) body.push(diffBlock(e.diff));
      if (e.output !== "") body.push(el("pre", "out", e.output));
      if (body.length > 0) return details(e.id, head, body);
      const row = el("div", "row");
      row.append(head);
      return row;
    }
    case "verify": {
      const head = el("span", `verify ${e.ok ? "ok" : "fail"}`);
      head.append(el("span", "icon", e.ok ? "✓" : "✗"), el("span", "name", "검증"), el("span", "target", `${e.command}${e.cwd === "" ? "" : ` (${e.cwd})`}${e.attempt > 1 ? ` — ${e.attempt}번째` : ""}`));
      return details(e.id, head, [el("pre", "out", e.output)]);
    }
    case "approval": {
      const card = el("div", `approval ${e.state}`);
      const title = el("div", "title");
      title.append(el("span", "name", "승인 요청"), el("span", "target", `${e.tool} ${e.target}`), el("span", `badge ${e.grade}`, GRADE[e.grade] ?? e.grade));
      card.append(title);
      if (e.cwd !== undefined) card.append(el("div", "note", `실행 폴더: ${e.cwd}`));
      if (e.reason !== undefined) card.append(el("div", "note", `판정 이유: ${e.reason}`));
      if (e.grade === "destructive" && e.state === "pending") card.append(el("div", "info warn", "되돌리기 어려운 작업입니다. 승인하면 확인 창을 한 번 더 띄웁니다."));
      if (e.dirtyFiles !== undefined) card.append(el("div", "info warn", `저장하지 않은 편집기 파일 ${e.dirtyFiles}개가 있습니다 — 명령이 그 파일을 바꾸면 편집 내용과 어긋날 수 있습니다.`));
      if (e.preview !== undefined) card.append(diffBlock(e.preview));
      if (e.state === "pending" && !readOnly) {
        const feedback = el("input", "feedback");
        feedback.placeholder = "거절 이유(모델에게 전달, 선택)";
        const actions = el("div", "actions");
        actions.append(
          button("승인", () => send({ type: "approve", id: e.id }), "btn primary"),
          button("거절", () => send({ type: "reject", id: e.id, feedback: feedback.value })),
        );
        if (e.paths.length > 0 && e.preview !== undefined) actions.append(button("diff 편집기로 보기", () => send({ type: "openApproval", id: e.id }), "btn secondary"));
        card.append(feedback, actions);
      } else {
        const label = { pending: "대기 중", approved: "승인함", rejected: "거절함", withdrawn: "거둠(정책 변경·중지)" }[e.state];
        card.append(el("div", "state", e.feedback === undefined ? label : `${label}: ${e.feedback}`));
      }
      return card;
    }
    case "rules": {
      const box = el("div", "rules");
      box.append(el("div", "title", "AGENTS.md 규칙 후보"));
      box.append(el("div", "note", "지시문에서 앞으로도 지킬 규칙으로 보이는 문장입니다. 반영하면 diff 승인을 거쳐 AGENTS.md 에 한 줄을 더합니다."));
      if (e.error !== undefined) box.append(el("div", "info warn", `모델 출력이 형식에 맞지 않아 일부 후보를 만들지 못했습니다: ${e.error.split("\n")[0] ?? ""}`));
      for (const a of e.applied) {
        const done = el("div", "rule applied");
        done.append(el("div", "text", `✓ 자동 반영: ${a.rule}`), el("div", "note", a.file));
        if (a.diff !== undefined) done.append(diffBlock(a.diff));
        const checkpoint = a.checkpoint;
        if (checkpoint !== undefined && !readOnly) done.append(button("반영 전으로 되돌리기", () => send({ type: "restore", checkpoint }), "btn secondary"));
        box.append(done);
      }
      for (const r of e.items) {
        const item = el("div", `rule ${r.state}`);
        item.append(el("div", "text", r.rule));
        item.append(el("div", "note", `원문: ${r.sentence}`));
        item.append(el("div", "note", `대상: ${r.file} › ${r.heading}${r.newHeading ? " (새 절)" : ""}${r.newFile ? " (새 파일)" : ""}${r.common ? " · 공통 규칙으로 보임" : ""}`));
        if (r.conflict !== undefined) item.append(el("div", "info warn", `기존 규칙과 충돌할 수 있습니다: ${r.conflict}`));
        if (r.overLimit === true) item.append(el("div", "info warn", "더하면 AGENTS.md 상한을 넘습니다 — 반영 뒤 규칙을 합치거나 줄이세요."));
        if (r.state === "pending" && !readOnly) {
          const actions = el("div", "actions");
          actions.append(button("반영", () => send({ type: "ruleApply", entry: e.id, candidate: r.id }), "btn primary"));
          if (r.common && r.file !== "AGENTS.md") actions.append(button("루트로 반영", () => send({ type: "ruleApply", entry: e.id, candidate: r.id, toRoot: true }), "btn secondary"));
          actions.append(button("버리기", () => send({ type: "ruleDismiss", entry: e.id, candidate: r.id }), "btn secondary"));
          item.append(actions);
        } else if (r.state !== "pending") {
          const label = { working: "반영 중 — diff 승인을 기다립니다", applied: "반영함", rejected: "반영하지 않음(승인 거절)", duplicate: "이미 있는 규칙", failed: "반영 실패", dismissed: "버림" }[r.state];
          item.append(el("div", "state", r.note === undefined ? label : `${label}: ${r.note}`));
          const checkpoint = r.checkpoint;
          if (r.state === "applied" && checkpoint !== undefined && !readOnly) {
            item.append(button("반영 전으로 되돌리기", () => send({ type: "restore", checkpoint }), "btn secondary"));
          }
        }
        box.append(item);
      }
      return box;
    }
    case "summary": {
      const box = el("div", `summary ${e.status}`);
      box.append(el("div", "title", `${STATUS[e.status] ?? e.status}${e.steps > 0 ? ` — ${e.steps}단계` : ""}`));
      if (e.summary !== "") box.append(markdown(e.summary, "text"));
      if (e.usage !== undefined) box.append(el("div", "label", e.usage));
      if (e.changedFiles.length > 0) {
        box.append(el("div", "label", `바뀐 파일 ${e.changedFiles.length}개`), fileLinks(e.changedFiles, e.startCheckpoint));
        const checkpoint = e.startCheckpoint;
        if (checkpoint !== undefined && !readOnly) {
          box.append(button("작업 전으로 되돌리기", () => send({ type: "restore", checkpoint }), "btn secondary"));
        }
      }
      return box;
    }
  }
}

function render(state: ToWebview): void {
  last = state;
  const root = document.getElementById("app");
  if (root === null) return;
  const log = document.getElementById("log");
  const nearBottom = log === null || log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  const draft = (document.getElementById("goal") as HTMLTextAreaElement | null)?.value ?? "";

  const top = el("div", "top");
  if (state.folders.length > 1) {
    const select = el("select", "folder");
    for (const f of state.folders) {
      const o = el("option", undefined, f.name);
      o.value = f.key;
      o.selected = f.key === state.folder;
      select.append(o);
    }
    select.disabled = state.chat.busy;
    select.addEventListener("change", () => send({ type: "selectFolder", key: select.value }));
    top.append(select);
  }
  const status = el("span", `core ${state.core}`);
  const h = state.chat.header;
  const mode = h?.mode ?? state.selection?.mode;
  status.textContent = [
    { stopped: "코어 대기", starting: "코어 시작 중…", ready: "준비", error: "코어 오류" }[state.core],
    h?.model ?? state.selection?.model,
    mode === undefined ? undefined : mode === "auto" ? "자동 모드" : "승인 모드",
    state.trusted ? undefined : "읽기 전용",
  ]
    .filter((x) => x !== undefined)
    .join(" · ");
  if (state.coreError !== undefined) status.title = state.coreError;
  top.append(status);

  const list = el("div", "log");
  list.id = "log";
  if (state.chat.history !== undefined) {
    const box = el("div", "history");
    box.append(el("div", "label", "지난 작업"));
    if (state.chat.history.length === 0) box.append(el("div", "info muted", "기록이 없습니다."));
    for (const t of state.chat.history) {
      const item = el("a", "history-item");
      item.href = "#";
      item.append(el("span", `status ${t.status ?? ""}`, t.status === undefined ? "—" : (STATUS[t.status] ?? t.status)), el("span", "goal-text", t.goal), el("span", "time", t.startedAt.replace("T", " ").slice(0, 16)));
      item.addEventListener("click", (ev) => {
        ev.preventDefault();
        send({ type: "openTask", taskId: t.taskId });
      });
      box.append(item);
    }
    list.append(box);
  }
  if (state.chat.viewing !== undefined) list.append(el("div", "info muted", "지난 작업(읽기 전용)"));
  if (state.chat.entries.length === 0 && state.chat.history === undefined) {
    list.append(el("div", "empty", state.folders.length === 0 ? "폴더를 열면 작업을 맡길 수 있습니다." : "할 일을 적고 Ctrl+Enter 로 시작합니다."));
  }
  for (const e of state.chat.entries) list.append(renderEntry(e, state.chat.viewing !== undefined));
  if (state.chat.queue !== undefined) list.append(el("div", "info warn", `모델 대기 중 — 순번 ${state.chat.queue.position} (앞에 ${state.chat.queue.ahead}건)`));
  else if (state.chat.busy) list.append(el("div", "info muted working", "작업 중…"));

  const composer = el("div", "composer");
  const input = el("textarea", "goal");
  input.id = "goal";
  input.rows = 3;
  input.placeholder = state.chat.busy ? "작업이 끝나면 다음 일을 맡길 수 있습니다" : "무엇을 할까요? (Ctrl+Enter 로 시작)";
  input.value = draft;
  input.disabled = state.chat.busy || state.folders.length === 0;
  const start = (): void => {
    const goal = input.value.trim();
    if (goal === "" || state.chat.busy) return;
    input.value = "";
    send({ type: "start", goal });
  };
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
      ev.preventDefault();
      start();
    }
  });
  const actions = el("div", "actions");
  if (state.chat.busy) actions.append(button("중지", () => send({ type: "cancel" }), "btn danger"));
  else actions.append(button("시작", start, "btn primary"));
  composer.append(input, actions);

  root.replaceChildren(top, list, composer);
  if (nearBottom) list.scrollTop = list.scrollHeight;
  if (!input.disabled && document.activeElement === document.body) input.focus();
}

window.addEventListener("message", (event: MessageEvent<ToWebview | ToWebviewCommand>) => {
  if (event.data?.type === "state") render(event.data);
  else if (event.data?.type === "focusInput") (document.getElementById("goal") as HTMLTextAreaElement | null)?.focus();
});
send({ type: "ready" });
if (last !== undefined) render(last);
