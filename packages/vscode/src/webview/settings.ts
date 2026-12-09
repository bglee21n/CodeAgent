/**
 * 설정 웹뷰 스크립트(3단계 계획 M22). 확장이 보낸 값 목록을 그리고, 입력 글만 돌려보낸다.
 * 검증·저장은 확장 → 코어가 한다. innerHTML 을 쓰지 않는다.
 */
import type { SettingField } from "@codeagent/protocol";
import { editableIn, formatValue, groupFields, scopeValue, SOURCE_LABEL, type FromSettings, type ToSettings } from "../model/settings-form.js";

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

/** 다시 그려도 입력 중인 글을 잃지 않게 */
const drafts = new Map<string, string>();

function input(field: SettingField, initial: string, disabled: boolean): HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  const key = field.key;
  const value = drafts.get(key) ?? initial;
  let node: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement;
  if (field.kind === "enum" || field.kind === "boolean") {
    const select = el("select", "input");
    const options = field.kind === "boolean" ? ["true", "false"] : (field.options ?? []);
    for (const o of ["", ...options]) {
      const opt = el("option", undefined, o === "" ? "(아래 층 값)" : o);
      opt.value = o;
      select.append(opt);
    }
    select.value = value;
    node = select;
  } else if (field.kind === "list" || field.kind === "json") {
    const area = el("textarea", "input");
    area.rows = Math.min(10, Math.max(2, value.split("\n").length));
    area.value = value;
    if (field.kind === "list") area.placeholder = "한 줄에 하나";
    node = area;
  } else {
    const box = el("input", "input");
    box.type = field.kind === "number" ? "number" : "text";
    box.value = value;
    node = box;
  }
  node.disabled = disabled;
  node.addEventListener("input", () => drafts.set(key, node.value));
  node.setAttribute("aria-label", key);
  return node;
}

function fieldRow(field: SettingField, state: ToSettings): HTMLElement {
  const row = el("div", "field");
  const head = el("div", "head");
  head.append(el("span", "key", field.key), el("span", `badge src-${field.source}`, SOURCE_LABEL[field.source]));
  row.append(head);
  const editable = editableIn(field, state.scope, state.trusted);
  const own = scopeValue(field, state.scope);
  const shown = field.kind === "json" ? JSON.stringify(field.value) : formatValue(field, field.value).split("\n").join(", ");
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
  const control = input(field, own === undefined ? "" : formatValue(field, own), false);
  const actions = el("div", "actions");
  actions.append(
    button("저장", () => {
      send({ type: "save", key: field.key, text: control.value });
      drafts.delete(field.key);
    }, "btn primary"),
  );
  if (own !== undefined) actions.append(button("이 범위에서 지우기", () => send({ type: "reset", key: field.key }), "btn secondary"));
  row.append(control, actions);
  const issues = state.issues[field.key];
  if (issues !== undefined && issues.length > 0) for (const i of issues) row.append(el("div", "info error", i));
  return row;
}

function render(state: ToSettings): void {
  const root = document.getElementById("app");
  if (root === null) return;
  root.replaceChildren();

  const top = el("div", "top");
  top.append(el("h1", undefined, `CodeAgent 설정 — ${state.folder}`));
  const scopes = el("div", "scopes");
  const tab = (scope: ToSettings["scope"], label: string): HTMLButtonElement => {
    const b = button(label, () => send({ type: "scope", scope }), state.scope === scope ? "btn primary" : "btn secondary");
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
    box.append(el("h2", undefined, group));
    for (const f of fields) box.append(fieldRow(f, state));
    root.append(box);
  }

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
}

window.addEventListener("message", (event: MessageEvent<unknown>) => {
  const m = event.data as ToSettings | undefined;
  if (m?.type === "state") render(m);
});
send({ type: "ready" });
