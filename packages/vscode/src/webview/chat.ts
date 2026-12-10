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
const GRADE_FULL: Record<string, string> = {
  read: "읽기",
  write: "파일 수정",
  write_protected: "보호 파일 수정",
  verify: "검증 명령",
  exec: "그 밖의 명령",
  network: "네트워크·원격 반영",
  destructive: "삭제·되돌릴 수 없음",
};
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

/** 표시 설정으로 펼쳐 둔 것을 사용자가 접었다 */
const closed = new Set<string>();

function details(id: string, summary: HTMLElement, body: HTMLElement[], openByDefault = false): HTMLElement {
  const d = el("details", "fold");
  d.open = opened.has(id) || (openByDefault && !closed.has(id));
  d.addEventListener("toggle", () => {
    if (d.open) {
      opened.add(id);
      closed.delete(id);
    } else {
      opened.delete(id);
      closed.add(id);
    }
    vscode.setState({ opened: [...opened] });
  });
  const s = el("summary");
  s.append(summary);
  d.append(s, ...body);
  return d;
}

function fileLinks(e: Extract<Entry, { kind: "summary" }>, readOnly: boolean): HTMLElement {
  const ul = el("ul", "files");
  const checkpoint = e.startCheckpoint;
  const stats = new Map((e.fileStats ?? []).map((s) => [s.path, s]));
  const restored = new Set(e.restored ?? []);
  for (const f of e.changedFiles) {
    const li = el("li");
    if (checkpoint === undefined) li.append(el("span", "file-name", f));
    else {
      const a = el("a", "link file-name", f);
      a.href = "#";
      a.title = "작업 전과 비교";
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        send({ type: "openDiff", path: f, checkpoint });
      });
      li.append(a);
    }
    const st = stats.get(f);
    if (st !== undefined) {
      const n = el("span", "numstat");
      if (st.binary) n.append(el("span", "muted", "이진"));
      else n.append(el("span", "add", `+${st.added}`), el("span", "del", `−${st.removed}`));
      li.append(n);
    }
    if (restored.has(f)) li.append(el("span", "muted", "되돌림"));
    else if (checkpoint !== undefined && !readOnly) {
      const b = button("↺", () => send({ type: "restoreFile", entry: e.id, checkpoint, path: f }), "icon-btn restore-file");
      b.title = "이 파일만 작업 전으로 되돌리기";
      b.setAttribute("aria-label", `${f} 되돌리기`);
      li.append(b);
    }
    ul.append(li);
  }
  return ul;
}

/** 승인 카드에 이미 한 번 초점을 줬다(다시 그려도 빼앗지 않는다) */
const focusedCards = new Set<string>();

function renderEntry(e: Entry, readOnly: boolean): HTMLElement {
  switch (e.kind) {
    case "goal": {
      const box = el("div", "goal", e.text);
      if (e.attachments !== undefined && e.attachments.length > 0) {
        const chips = el("div", "chips");
        for (const a of e.attachments) chips.append(el("span", "chip", `@${a}`));
        box.append(chips);
      }
      return box;
    }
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
      return details(e.id, el("span", "muted", "추론"), [el("pre", "out", e.text)], last?.display?.reasoningOpen === true);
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
        feedback.placeholder = "거절 이유(모델에게 전달, 선택) — Enter 로 거절";
        feedback.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !ev.ctrlKey && !ev.metaKey) {
            ev.preventDefault();
            send({ type: "reject", id: e.id, feedback: feedback.value });
          }
        });
        card.tabIndex = 0;
        card.dataset["approval"] = e.id;
        card.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
            ev.preventDefault();
            send({ type: "approve", id: e.id });
          } else if (ev.key === "Escape" && ev.target !== feedback) {
            ev.preventDefault();
            feedback.focus();
          }
        });
        card.append(el("div", "keys", "Ctrl+Enter 승인 · Esc 거절 이유 쓰기"));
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
        box.append(el("div", "label", `바뀐 파일 ${e.changedFiles.length}개`), fileLinks(e, readOnly));
        const checkpoint = e.startCheckpoint;
        if (checkpoint !== undefined && !readOnly) {
          box.append(button("작업 전으로 되돌리기", () => send({ type: "restore", checkpoint }), "btn secondary"));
        }
      }
      return box;
    }
  }
}

/** 지난 작업: 검색·날짜 묶음·지우기 */
let historyQuery = "";

function dayGroup(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "이전";
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const t = d.getTime();
  if (t >= start) return "오늘";
  if (t >= start - 86_400_000) return "어제";
  if (t >= start - 6 * 86_400_000) return "이번 주";
  return "이전";
}

function historyBox(history: NonNullable<ToWebview["chat"]["history"]>): HTMLElement {
  const box = el("div", "history");
  const head = el("div", "history-head");
  head.append(el("span", "label", "지난 작업"));
  const close = button("닫기", () => send({ type: "closeHistory" }), "icon-btn");
  head.append(close);
  box.append(head);
  const search = el("input", "history-search");
  search.type = "search";
  search.placeholder = "지시·요약에서 찾기";
  search.value = historyQuery;
  const body = el("div", "history-body");
  const fill = (): void => {
    const q = historyQuery.trim().toLowerCase();
    const shown = history.filter((t) => q === "" || t.goal.toLowerCase().includes(q) || (t.summary ?? "").toLowerCase().includes(q));
    body.replaceChildren();
    if (shown.length === 0) body.append(el("div", "info muted", history.length === 0 ? "기록이 없습니다." : "찾는 기록이 없습니다."));
    let group = "";
    for (const t of shown) {
      const g = dayGroup(t.startedAt);
      if (g !== group) {
        group = g;
        body.append(el("div", "history-group", g));
      }
      const row = el("div", "history-row");
      const item = el("a", "history-item");
      item.href = "#";
      const icon = { done: "✓", verify_failed: "!", max_steps: "…", cancelled: "⊘", failed: "✗" }[t.status ?? "failed"] ?? "—";
      const st = el("span", `status ${t.status ?? ""}`, t.status === undefined ? "—" : icon);
      st.title = t.status === undefined ? "끝나지 않음" : (STATUS[t.status] ?? t.status);
      item.append(st, el("span", "goal-text", t.goal.split("\n")[0] ?? ""), el("span", "time", t.startedAt.replace("T", " ").slice(g === "오늘" || g === "어제" ? 11 : 5, 16)));
      item.title = t.summary ?? t.goal;
      item.addEventListener("click", (ev) => {
        ev.preventDefault();
        send({ type: "openTask", taskId: t.taskId });
      });
      const del = button("✕", () => send({ type: "deleteTask", taskId: t.taskId }), "icon-btn");
      del.title = "기록 지우기";
      del.setAttribute("aria-label", "기록 지우기");
      row.append(item, del);
      body.append(row);
    }
  };
  search.addEventListener("input", () => {
    historyQuery = search.value;
    fill();
  });
  fill();
  box.append(search, body);
  return box;
}

const MODE_SHORT: Record<string, string> = { approve: "승인 모드", auto: "자동 모드" };
let toolsOpen = false;

function select<T extends string>(choices: ReadonlyArray<{ value: T; label: string; picked: boolean; detail?: string }>, title: string, onPick: (value: T) => void): HTMLSelectElement {
  const box = el("select", "pick");
  box.title = title;
  box.setAttribute("aria-label", title);
  for (const c of choices) {
    const o = el("option", undefined, c.label);
    o.value = c.value;
    o.selected = c.picked;
    if (c.detail !== undefined) o.title = c.detail;
    box.append(o);
  }
  box.addEventListener("change", () => onPick(box.value as T));
  return box;
}

function kilo(n: number): string {
  return n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n);
}

/** 등급 × 모드 표(코어의 표 그대로, 읽기 전용) */
function toolsPanel(state: ToWebview): HTMLElement {
  const panel = el("div", "tools-panel");
  panel.append(el("div", "label", "도구 등급과 승인"));
  const mode = state.chat.header?.mode ?? state.picker?.modes.find((m) => m.picked)?.value ?? "approve";
  const table = el("table", "grades");
  const head = el("tr");
  head.append(el("th", undefined, "등급"));
  for (const m of ["approve", "auto"] as const) head.append(el("th", m === mode ? "now" : undefined, MODE_SHORT[m]));
  table.append(head);
  for (const [grade, row] of Object.entries(state.policy ?? {})) {
    const tr = el("tr");
    tr.append(el("td", undefined, GRADE_FULL[grade] ?? grade));
    for (const m of ["approve", "auto"] as const) tr.append(el("td", `${row[m]}${m === mode ? " now" : ""}`, ACTION[row[m]] ?? row[m]));
    table.append(tr);
  }
  panel.append(table, el("div", "note", "표는 코어의 정책 표입니다(바꿀 수 없음). 등록 도구·MCP 도구를 끄려면 설정에서."));
  panel.append(button("설정 열기", () => send({ type: "openSettings" }), "btn secondary"));
  return panel;
}

function renderComposer(state: ToWebview, draft: string): HTMLElement {
  const composer = el("div", "composer");
  const busy = state.chat.busy;
  const chips = state.chat.attachments ?? [];
  if (chips.length > 0) {
    const row = el("div", "chips");
    for (const c of chips) {
      const chip = el("span", "chip");
      chip.title = c.detail;
      chip.append(el("span", undefined, `@${c.label}`));
      const x = button("✕", () => send({ type: "removeContext", id: c.id }), "chip-x");
      x.setAttribute("aria-label", `${c.label} 빼기`);
      chip.append(x);
      row.append(chip);
    }
    composer.append(row);
  }
  const input = el("textarea", "goal");
  input.id = "goal";
  input.rows = 3;
  input.placeholder = busy ? "작업이 끝나면 다음 일을 맡길 수 있습니다" : "무엇을 할까요? @ 로 맥락 붙이기 · Ctrl+Enter 로 시작";
  input.value = draft;
  input.disabled = busy || state.folders.length === 0;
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
  // 줄 맨 앞이나 빈칸 뒤에 @ 를 치면 맥락 고르기(@ 는 지운다)
  input.addEventListener("input", (ev) => {
    const e = ev as InputEvent;
    if (e.data !== "@") return;
    const at = input.selectionStart - 1;
    const before = at > 0 ? input.value[at - 1] : " ";
    if (before !== undefined && /\s/.test(before)) {
      input.value = input.value.slice(0, at) + input.value.slice(at + 1);
      input.setSelectionRange(at, at);
      send({ type: "addContext" });
    }
  });
  composer.append(input);

  const bar = el("div", "toolbar");
  const ctx = button("@", () => send({ type: "addContext" }), "icon-btn at");
  ctx.title = "맥락 붙이기(파일·선택 영역·문제·변경 내용)";
  ctx.disabled = busy || state.folders.length === 0;
  bar.append(ctx);
  const p = state.picker;
  if (p !== undefined) {
    if (p.modes.length > 1) bar.append(select(p.modes, "모드(이 창에서만)", (mode) => send({ type: "select", mode })));
    else if (p.modes[0] !== undefined) bar.append(el("span", "pick-fixed", p.modes[0].label));
    if (p.models.length > 0) bar.append(select(p.models, "모델(이 창에서만)", (model) => send({ type: "select", model })));
    if (p.reasoning.length > 0) bar.append(select(p.reasoning, "추론 강도(이 창에서만)", (reasoning) => send({ type: "select", reasoning })));
  }
  if (state.policy !== undefined) {
    const tools = button("도구", () => {
      toolsOpen = !toolsOpen;
      if (last !== undefined) render(last);
    }, `icon-btn${toolsOpen ? " on" : ""}`);
    tools.title = "도구 등급과 승인 표";
    tools.setAttribute("aria-expanded", String(toolsOpen));
    bar.append(tools);
  }
  bar.append(el("span", "spacer"));
  const used = state.chat.contextTokens;
  if (used !== undefined && state.contextBudget !== undefined) {
    const ratio = Math.min(1, used / state.contextBudget);
    const gauge = el("span", `gauge${ratio >= 0.8 ? " warn" : ""}`);
    gauge.title = `마지막 모델 호출 입력 ${used} 토큰 / 작업 예산 ${state.contextBudget} 토큰 — 넘으면 오래된 대화를 줄입니다`;
    const meter = el("span", "meter");
    const fill = el("span", "fill");
    fill.style.width = `${Math.round(ratio * 100)}%`;
    meter.append(fill);
    gauge.append(meter, el("span", undefined, `${kilo(used)}/${kilo(state.contextBudget)}`));
    bar.append(gauge);
  }
  if (busy) bar.append(button("중지", () => send({ type: "cancel" }), "btn danger"));
  else {
    const go = button("시작", start, "btn primary");
    go.disabled = state.folders.length === 0;
    bar.append(go);
  }
  composer.append(bar);
  if (toolsOpen && state.policy !== undefined) composer.append(toolsPanel(state));
  return composer;
}

function render(state: ToWebview): void {
  last = state;
  const root = document.getElementById("app");
  if (root === null) return;
  // 표시 설정(UI 설정 3단계): 글자 크기·코드 줄 바꿈
  document.body.dataset["size"] = state.display?.fontSize ?? "normal";
  document.body.classList.toggle("wrap-code", state.display?.wrapCode === true);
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
  if (state.chat.history !== undefined) list.append(historyBox(state.chat.history));
  if (state.chat.viewing !== undefined) list.append(el("div", "info muted", "지난 작업(읽기 전용)"));
  if (state.chat.entries.length === 0 && state.chat.history === undefined) {
    list.append(el("div", "empty", state.folders.length === 0 ? "폴더를 열면 작업을 맡길 수 있습니다." : "할 일을 적고 Ctrl+Enter 로 시작합니다."));
  }
  for (const e of state.chat.entries) list.append(renderEntry(e, state.chat.viewing !== undefined));
  if (state.chat.queue !== undefined) list.append(el("div", "info warn", `모델 대기 중 — 순번 ${state.chat.queue.position} (앞에 ${state.chat.queue.ahead}건)`));
  else if (state.chat.busy) list.append(el("div", "info muted working", "작업 중…"));

  const composer = renderComposer(state, draft);
  root.replaceChildren(top, list, composer);
  if (nearBottom) list.scrollTop = list.scrollHeight;
  const input = document.getElementById("goal") as HTMLTextAreaElement | null;
  // 새 승인 요청이 오면 카드에 초점(입력 중이 아닐 때) — Ctrl+Enter 로 바로 승인
  const card = list.querySelector<HTMLElement>(".approval.pending[data-approval]");
  const typing = document.activeElement === input && (input?.value ?? "") !== "";
  if (card !== null && !focusedCards.has(card.dataset["approval"] ?? "") && !typing) {
    focusedCards.add(card.dataset["approval"] ?? "");
    card.focus();
  } else if (input !== null && !input.disabled && document.activeElement === document.body) input.focus();
}

window.addEventListener("message", (event: MessageEvent<ToWebview | ToWebviewCommand>) => {
  if (event.data?.type === "state") render(event.data);
  else if (event.data?.type === "focusInput") (document.getElementById("goal") as HTMLTextAreaElement | null)?.focus();
});
send({ type: "ready" });
if (last !== undefined) render(last);
