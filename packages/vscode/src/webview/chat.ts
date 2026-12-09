/**
 * 채팅 웹뷰 스크립트(3단계 계획 M19). 확장이 보낸 상태를 그리고 입력만 돌려보낸다 — 상태는 확장에 있다.
 * innerHTML 을 쓰지 않는다(모델 출력·파일 내용을 그대로 그리므로 textContent 로만).
 */
import type { Entry } from "../model/chat-state.js";
import type { FromWebview, ToWebview } from "../model/messages.js";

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
      box.append(el("div", "label", "계획"), el("div", "text", e.text));
      return box;
    }
    case "assistant":
      return el("div", "assistant text", e.text);
    case "reasoning":
      return details(e.id, el("span", "muted", "추론"), [el("pre", "out", e.text)]);
    case "tool": {
      const icon = { running: "⋯", ok: "✓", fail: "✗", denied: "⊘", deferred: "↺" }[e.status];
      const head = el("span", `tool ${e.status}`);
      head.append(el("span", "icon", icon), el("span", "name", e.tool), el("span", "target", e.target), el("span", `badge ${e.grade}`, `${GRADE[e.grade] ?? e.grade} → ${ACTION[e.action] ?? e.action}`));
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
    case "summary": {
      const box = el("div", `summary ${e.status}`);
      box.append(el("div", "title", `${STATUS[e.status] ?? e.status}${e.steps > 0 ? ` — ${e.steps}단계` : ""}`));
      if (e.summary !== "") box.append(el("div", "text", e.summary));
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
  const tools = el("span", "tools");
  tools.append(button("기록", () => send({ type: "history" }), "icon-btn"), button("새 대화", () => send({ type: "clear" }), "icon-btn"), button("로그", () => send({ type: "showLog" }), "icon-btn"));
  top.append(tools);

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

window.addEventListener("message", (event: MessageEvent<ToWebview>) => {
  if (event.data?.type === "state") render(event.data);
});
send({ type: "ready" });
if (last !== undefined) render(last);
