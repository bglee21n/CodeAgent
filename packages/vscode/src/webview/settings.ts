/**
 * 설정 웹뷰 스크립트(3단계 계획 M22 · UI 설정 1단계). 확장이 보낸 값 목록을 그리고, 입력 글만 돌려보낸다.
 * 검증·저장은 확장 → 코어가 한다. innerHTML 을 쓰지 않는다.
 * 1단계: 한국어 이름·설명, 검색, 목록 편집(빼기만 하는 워크스페이스 목록은 체크 상자), 고치는 중 검증, 아래 저장 막대.
 */
import type { SettingField } from "@codeagent/protocol";
import { editableIn, formatValue, groupFields, matchesQuery, scopeValue, SOURCE_LABEL, type FromSettings, type SettingsValidation, type ToSettings } from "../model/settings-form.js";

interface VsCodeApi {
  postMessage(message: FromSettings): void;
}
declare function acquireVsCodeApi(): VsCodeApi;

const vscode = acquireVsCodeApi();
const send = (m: FromSettings): void => vscode.postMessage(m);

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

/** 고치는 중인 글(키 → 글). 저장 막대가 이것을 보낸다. 범위를 바꾸면 비운다 */
const drafts = new Map<string, string>();
/** 고치는 중 검증 결과 */
const live = new Map<string, string[]>();
let query = "";
let last: ToSettings | undefined;
let lastScope: ToSettings["scope"] | undefined;
const timers = new Map<string, number>();

function setDraft(field: SettingField, text: string, original: string): void {
  if (text === original) {
    drafts.delete(field.key);
    live.delete(field.key);
    showIssues(field.key);
  } else {
    drafts.set(field.key, text);
    const old = timers.get(field.key);
    if (old !== undefined) window.clearTimeout(old);
    timers.set(
      field.key,
      window.setTimeout(() => send({ type: "validate", key: field.key, text }), 300),
    );
  }
  const row = document.querySelector<HTMLElement>(`.field[data-key="${CSS.escape(field.key)}"]`);
  row?.classList.toggle("dirty", drafts.has(field.key));
  renderBar();
}

function showIssues(key: string): void {
  const box = document.querySelector<HTMLElement>(`.field[data-key="${CSS.escape(key)}"] .issues`);
  if (box === null) return;
  box.replaceChildren();
  const list = live.get(key) ?? last?.issues[key] ?? [];
  for (const i of list) box.append(el("div", "info error", i));
  if (drafts.has(key) && live.has(key) && list.length === 0) box.append(el("div", "info ok", "저장할 수 있습니다"));
}

/** 한 줄에 하나인 목록 편집기 */
function listEditor(field: SettingField, original: string): HTMLElement {
  const box = el("div", "list-editor");
  const items = (drafts.get(field.key) ?? original).split("\n").filter((l) => l.trim() !== "");
  const sync = (): void => {
    const values = [...box.querySelectorAll<HTMLInputElement>("input.item")].map((i) => i.value.trim()).filter((v) => v !== "");
    setDraft(field, values.join("\n"), original);
  };
  const row = (value: string): HTMLElement => {
    const r = el("div", "list-row");
    const input = el("input", "input item");
    input.value = value;
    input.setAttribute("aria-label", `${field.label ?? field.key} 항목`);
    input.addEventListener("input", sync);
    const x = button("✕", () => {
      r.remove();
      sync();
    }, "icon-btn");
    x.title = "빼기";
    x.setAttribute("aria-label", "빼기");
    r.append(input, x);
    return r;
  };
  const rows = el("div", "list-rows");
  for (const v of items) rows.append(row(v));
  const add = button("+ 추가", () => {
    const r = row("");
    rows.append(r);
    r.querySelector("input")?.focus();
  }, "btn secondary small");
  box.append(rows, add);
  return box;
}

/** 워크스페이스에서 빼기만 하는 목록: 사용자 목록에 체크 */
function subsetEditor(field: SettingField, original: string, choices: readonly string[]): HTMLElement {
  const box = el("div", "subset");
  const own = original === "" ? choices : original.split("\n");
  const selected = new Set((drafts.get(field.key) ?? own.join("\n")).split("\n").filter((x) => x !== ""));
  if (choices.length === 0) box.append(el("div", "note", "사용자 설정의 목록이 비어 있어 뺄 것이 없습니다."));
  for (const c of choices) {
    const label = el("label", "check");
    const box2 = el("input");
    box2.type = "checkbox";
    box2.checked = selected.has(c);
    box2.addEventListener("change", () => {
      if (box2.checked) selected.add(c);
      else selected.delete(c);
      setDraft(field, choices.filter((x) => selected.has(x)).join("\n"), original === "" ? choices.join("\n") : original);
    });
    label.append(box2, el("span", undefined, c));
    box.append(label);
  }
  return box;
}

function control(field: SettingField, original: string, scope: ToSettings["scope"]): HTMLElement {
  const choices = field.subsetOf ?? field.options;
  if (field.kind === "list" && scope === "workspace" && choices !== undefined) return subsetEditor(field, original, choices);
  if (field.kind === "list" && field.options === undefined) return listEditor(field, original);
  const value = drafts.get(field.key) ?? original;
  let node: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  if (field.kind === "enum" || field.kind === "boolean") {
    const select = el("select", "input");
    const options = field.kind === "boolean" ? ["true", "false"] : (field.options ?? []);
    const names: Record<string, string> = { true: "켬", false: "끔", approve: "승인 모드(approve)", auto: "자동 모드(auto)" };
    for (const o of ["", ...options]) {
      const opt = el("option", undefined, o === "" ? "(아래 층 값을 따름)" : (names[o] ?? o));
      opt.value = o;
      select.append(opt);
    }
    select.value = value;
    node = select;
  } else if (field.kind === "list" || field.kind === "json") {
    const area = el("textarea", "input mono");
    area.rows = Math.min(12, Math.max(2, value.split("\n").length));
    area.value = value;
    if (field.kind === "list") area.placeholder = "한 줄에 하나";
    node = area;
  } else {
    const box = el("input", "input");
    box.type = field.kind === "number" ? "number" : "text";
    box.value = value;
    node = box;
  }
  node.addEventListener("input", () => setDraft(field, node.value, original));
  node.setAttribute("aria-label", field.label ?? field.key);
  return node;
}

function fieldRow(field: SettingField, state: ToSettings): HTMLElement {
  const row = el("div", `field${drafts.has(field.key) ? " dirty" : ""}`);
  row.dataset["key"] = field.key;
  const head = el("div", "head");
  head.append(el("span", "label", field.label ?? field.key));
  if (field.label !== undefined) head.append(el("code", "key", field.key));
  head.append(el("span", `badge src-${field.source}`, SOURCE_LABEL[field.source]));
  row.append(head);
  if (field.description !== undefined) row.append(el("div", "desc", field.description));
  const editable = editableIn(field, state.scope, state.trusted);
  const own = scopeValue(field, state.scope);
  const shown = field.value === undefined ? "" : field.kind === "json" ? JSON.stringify(field.value) : formatValue(field, field.value).split("\n").join(", ");
  row.append(el("div", "effective", `지금 값: ${shown === "" ? "(없음)" : shown.length > 240 ? `${shown.slice(0, 240)}…` : shown}`));
  if (!editable) {
    const why =
      state.scope === "workspace"
        ? !state.trusted
          ? "신뢰하지 않은 폴더 — 워크스페이스 설정을 쓰지 않습니다"
          : "워크스페이스에서 바꿀 수 없습니다(사용자 설정에서만, 또는 파일을 직접 고칩니다)"
        : "워크스페이스 범위에만 있는 키입니다";
    row.append(el("div", "note", why));
    return row;
  }
  const original = own === undefined ? "" : formatValue(field, own);
  row.append(control(field, original, state.scope));
  const actions = el("div", "actions");
  if (own !== undefined) actions.append(button("이 범위에서 지우기", () => send({ type: "reset", key: field.key }), "btn secondary small"));
  if (actions.childElementCount > 0) row.append(actions);
  row.append(el("div", "issues"));
  return row;
}

/** 아래 저장 막대 */
function renderBar(): void {
  let bar = document.getElementById("savebar");
  if (drafts.size === 0) {
    bar?.remove();
    return;
  }
  if (bar === null) {
    bar = el("div", "savebar");
    bar.id = "savebar";
    document.body.append(bar);
  }
  const bad = [...drafts.keys()].filter((k) => (live.get(k) ?? []).length > 0).length;
  bar.replaceChildren(
    el("span", "count", `바뀐 설정 ${drafts.size}개${bad > 0 ? ` — 문제 ${bad}개` : ""} · ${last?.scope === "workspace" ? "워크스페이스" : "사용자"} 범위`),
    button("되돌리기", () => {
      drafts.clear();
      live.clear();
      if (last !== undefined) render(last);
    }, "btn secondary"),
    button(`저장(${drafts.size})`, () => send({ type: "saveAll", items: [...drafts.entries()].map(([key, text]) => ({ key, text })) }), "btn primary"),
  );
}

function applyFilter(): void {
  for (const group of document.querySelectorAll<HTMLElement>("section.group[data-settings]")) {
    let shown = 0;
    for (const row of group.querySelectorAll<HTMLElement>(".field[data-key]")) {
      const field = last?.fields.find((f) => f.key === row.dataset["key"]);
      const ok = field === undefined || matchesQuery(field, query);
      row.hidden = !ok;
      if (ok) shown++;
    }
    group.hidden = shown === 0;
  }
  const none = document.getElementById("no-match");
  if (none !== null) none.hidden = document.querySelector("section.group[data-settings]:not([hidden])") !== null;
}

function render(state: ToSettings): void {
  const root = document.getElementById("app");
  if (root === null) return;
  if (lastScope !== undefined && lastScope !== state.scope) {
    drafts.clear();
    live.clear();
  }
  lastScope = state.scope;
  for (const key of state.saved ?? []) {
    drafts.delete(key);
    live.delete(key);
  }
  for (const key of Object.keys(state.issues)) live.delete(key);
  last = state;
  root.replaceChildren();

  const top = el("div", "top");
  top.append(el("h1", undefined, `CodeAgent 설정 — ${state.folder}`));
  const scopes = el("div", "scopes");
  const tab = (scope: ToSettings["scope"], label: string): HTMLButtonElement => {
    const b = button(label, () => {
      if (drafts.size > 0 && scope !== state.scope) drafts.clear();
      send({ type: "scope", scope });
    }, state.scope === scope ? "btn primary" : "btn secondary");
    b.setAttribute("aria-pressed", String(state.scope === scope));
    return b;
  };
  scopes.append(tab("user", "사용자"), tab("workspace", "워크스페이스"), button("파일 열기", () => send({ type: "openFile" }), "btn secondary"));
  top.append(scopes);
  top.append(
    el(
      "div",
      "note",
      state.scope === "user"
        ? `사용자 범위: ${state.userFile} — 모든 폴더에 적용됩니다.`
        : `워크스페이스 범위: ${state.workspaceFile} — 사용자 설정을 좁히기만 합니다(넓히는 값은 저장되지 않습니다).`,
    ),
  );
  const search = el("input", "input search");
  search.type = "search";
  search.placeholder = "설정 찾기(이름·키·설명)";
  search.value = query;
  search.setAttribute("aria-label", "설정 찾기");
  search.addEventListener("input", () => {
    query = search.value;
    applyFilter();
  });
  top.append(search);
  if (state.error !== undefined) top.append(el("div", "info error", state.error));
  root.append(top);

  // 게이트웨이 로그인(비밀값 칸은 없다 — 이름만 설정에, 값은 VS Code SecretStorage)
  if (state.logins.length > 0) {
    const box = el("section", "group");
    box.append(el("h2", undefined, "게이트웨이 로그인"));
    for (const l of state.logins) {
      const row = el("div", "field");
      row.append(el("div", "head", `${l.label} — 토큰 이름 ${l.secret}: ${l.stored ? "저장됨" : "없음"}`));
      const actions = el("div", "actions");
      actions.append(button(l.stored ? "다시 로그인" : "로그인", () => send({ type: "login", model: l.model }), "btn primary"));
      if (l.stored) actions.append(button("로그아웃", () => send({ type: "logout", secret: l.secret }), "btn secondary"));
      row.append(actions);
      box.append(row);
    }
    root.append(box);
  }

  for (const { group, fields } of groupFields(state.fields)) {
    const box = el("section", "group");
    box.dataset["settings"] = "1";
    box.append(el("h2", undefined, group));
    for (const f of fields) box.append(fieldRow(f, state));
    root.append(box);
  }
  const none = el("div", "note", "찾는 설정이 없습니다.");
  none.id = "no-match";
  none.hidden = true;
  root.append(none);

  const templates = el("section", "group");
  templates.append(el("h2", undefined, "AGENTS.md 템플릿"));
  templates.append(el("div", "note", "사용자 템플릿이 없으면 내장 템플릿을 씁니다. 편집하면 사용자 설정 폴더에 파일을 만들어 엽니다."));
  for (const t of state.templates) {
    const row = el("div", "field inline");
    row.append(el("span", "key", t.name), el("span", "badge", t.overridden ? "사용자 템플릿" : "내장"), button("편집", () => send({ type: "editTemplate", name: t.name }), "btn secondary"));
    templates.append(row);
  }
  templates.append(button("이 폴더에 AGENTS.md 만들기(파일마다 diff 승인)", () => send({ type: "initAgentsMd" }), "btn primary"));
  root.append(templates);

  if (state.patterns.length > 0) {
    const patterns = el("section", "group");
    patterns.append(el("h2", undefined, "넥사크로 패턴 템플릿"));
    patterns.append(el("div", "note", "넥사크로 작업에서 nexacro_pattern 도구가 꺼내는 코드 예시입니다. 편집하면 사용자 설정 폴더에 파일을 만들어 엽니다(같은 이름이면 내장을 대신합니다)."));
    for (const p of state.patterns) {
      const row = el("div", "field inline");
      row.append(
        el("span", "key", p.name),
        el("span", "note", p.title),
        el("span", "badge", p.overridden ? "사용자 패턴" : "내장"),
        button("편집", () => send({ type: "editTemplate", name: p.name, kind: "nexacro-pattern" }), "btn secondary"),
      );
      patterns.append(row);
    }
    root.append(patterns);
  }
  for (const f of state.fields) showIssues(f.key);
  applyFilter();
  renderBar();
}

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const m = event.data as ToSettings | SettingsValidation | undefined;
  if (m?.type === "state") render(m);
  else if (m?.type === "validation") {
    if (drafts.has(m.key)) live.set(m.key, m.issues);
    showIssues(m.key);
    renderBar();
  }
});
send({ type: "ready" });
