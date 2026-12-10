/**
 * 설정 웹뷰 스크립트(3단계 계획 M22 · UI 설정 1단계). 확장이 보낸 값 목록을 그리고, 입력 글만 돌려보낸다.
 * 검증·저장은 확장 → 코어가 한다. innerHTML 을 쓰지 않는다.
 * 1단계: 한국어 이름·설명, 검색, 목록 편집(빼기만 하는 워크스페이스 목록은 체크 상자), 고치는 중 검증, 아래 저장 막대.
 */
import type { SettingField } from "@codeagent/protocol";
import {
  editableIn,
  formatValue,
  groupFields,
  matchesQuery,
  namesOf,
  scopeValue,
  SOURCE_LABEL,
  TABS,
  tabOf,
  toggleInList,
  type FromSettings,
  type ModelCard,
  type SettingsTab,
  type SettingsValidation,
  type ToSettings,
} from "../model/settings-form.js";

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
let tab: SettingsTab = "models";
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

const GRADE_NAME: Record<string, string> = {
  read: "읽기",
  write: "파일 수정",
  write_protected: "보호 파일 수정",
  verify: "검증 명령",
  exec: "그 밖의 명령",
  network: "네트워크·원격 반영",
  destructive: "삭제·되돌릴 수 없음",
};
const ACTION_NAME: Record<string, string> = { auto: "자동", report: "진행 뒤 알림", ask: "승인" };

function section(title: string, note?: string): HTMLElement {
  const box = el("section", "group");
  box.append(el("h2", undefined, title));
  if (note !== undefined) box.append(el("div", "note", note));
  return box;
}

/** 다시 그려도 스크롤을 지킨다 */
function rerender(): void {
  const y = window.scrollY;
  if (last !== undefined) render(last);
  window.scrollTo(0, y);
}

function modelCard(m: ModelCard, state: ToSettings): HTMLElement {
  const card = el("div", `card${m.blocked ? " blocked" : ""}`);
  const head = el("div", "card-head");
  head.append(el("span", "card-title", m.label ?? m.id));
  if (m.label !== undefined) head.append(el("code", "key", m.id));
  head.append(el("span", `badge${m.external ? " external" : ""}`, m.external ? "외부(상용)" : "사내"));
  if (m.isDefault) head.append(el("span", "badge role", "기본"));
  if (m.isPlan) head.append(el("span", "badge role", "계획"));
  if (m.blocked) head.append(el("span", "badge warn", "허용 안 됨"));
  card.append(head);
  card.append(el("div", "note", `${m.model} @ ${m.baseUrl} · ${m.api === "anthropic" ? "Anthropic Messages" : "OpenAI 호환"}`));
  const facts: string[] = [];
  if (m.profile !== undefined) facts.push(`프로필 ${m.profile}`);
  if (m.contextBudget !== undefined) facts.push(`작업 컨텍스트 ${m.contextBudget.toLocaleString()} 토큰`);
  facts.push(m.cost ?? "단가 없음(토큰 수만 셈)");
  if (m.secret !== undefined) facts.push(`키 ${m.secret}: ${m.secretStored === true ? "저장됨" : "없음"}`);
  card.append(el("div", "note", facts.join(" · ")));
  const check = state.checks?.[m.id];
  if (check !== undefined) {
    if ("running" in check) card.append(el("div", "note", "연결 확인 중…"));
    else if (check.ok) card.append(el("div", "info ok", `✓ 답함 — ${(check.ms / 1000).toFixed(1)}초${check.reply === undefined || check.reply === "" ? "" : ` · "${check.reply}"`}`));
    else card.append(el("div", "info error", `✗ ${check.error ?? "실패"}`));
  }
  const actions = el("div", "actions");
  const running = check !== undefined && "running" in check;
  const test = button("연결 확인", () => send({ type: "checkModel", id: m.id }), "btn secondary small");
  test.disabled = running || m.blocked;
  test.title = m.blocked ? "허용 정책으로 쓸 수 없는 모델입니다" : "짧은 질문 하나로 답하는지 봅니다(코드는 보내지 않음)";
  actions.append(test);
  if (m.secret !== undefined) actions.append(button(m.secretStored === true ? "다시 로그인" : "키 넣기", () => send({ type: "login", model: m.id }), "btn secondary small"));
  if (state.scope === "user") actions.append(button("지우기", () => send({ type: "removeModel", id: m.id }), "btn secondary small"));
  card.append(actions);
  return card;
}

function addModelForm(state: ToSettings): HTMLElement {
  const form = el("details", "add-model");
  const summary = el("summary", undefined, "+ 모델 연결 더하기");
  form.append(summary);
  if (state.formError !== undefined) form.open = true;
  const grid = el("div", "form-grid");
  const row = (label: string, control: HTMLElement): void => {
    const l = el("label", "form-label", label);
    grid.append(l, control);
  };
  const api = el("select", "input");
  for (const [v, t] of [["openai", "OpenAI 호환(Chat Completions) — 사내 vLLM·Ollama·게이트웨이 포함"], ["anthropic", "Anthropic Messages API"]] as const) {
    const o = el("option", undefined, t);
    o.value = v;
    api.append(o);
  }
  const url = el("input", "input");
  url.placeholder = "https://gw.internal:8080/v1";
  const model = el("input", "input");
  model.placeholder = "공급자의 모델 이름(요청 본문의 model)";
  const id = el("input", "input");
  id.placeholder = "이 연결의 id(소문자·숫자·._-)";
  let idTouched = false;
  id.addEventListener("input", () => (idTouched = true));
  model.addEventListener("input", () => {
    if (!idTouched) id.value = model.value.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[^a-z0-9]+/, "").replace(/-+$/, "");
  });
  const where = el("select", "input");
  for (const [v, t] of [["internal", "사내 서버"], ["external", "외부(상용) 공급자 — 허용 정책·비밀값 필터·첫 전송 확인을 지남"]] as const) {
    const o = el("option", undefined, t);
    o.value = v;
    where.append(o);
  }
  const cost = el("input", "input");
  cost.placeholder = "선택: 1M 토큰당 입력 출력 [캐시] 통화 — 예: 3 15 USD";
  row("API 형식", api);
  row("주소", url);
  row("모델 이름", model);
  row("연결 id", id);
  row("위치", where);
  row("단가", cost);
  form.append(grid);
  if (state.formError !== undefined) form.append(el("div", "info error", state.formError));
  form.append(el("div", "note", "키는 이 화면에 쓰지 않습니다 — 더한 뒤 VS Code 입력 창(가림)에서 받아 SecretStorage 에만 둡니다."));
  const add = button("더하기", () => {
    if (url.value.trim() === "" || model.value.trim() === "" || id.value.trim() === "") return;
    send({ type: "addModel", api: api.value as "openai" | "anthropic", baseUrl: url.value, model: model.value, id: id.value, external: where.value === "external", cost: cost.value });
  }, "btn primary small");
  form.append(add);
  return form;
}

function modelsSection(state: ToSettings): HTMLElement {
  const box = section("모델 연결", "사용자 설정의 모델 연결입니다. 기본 모델·계획 모델은 아래 칸에서 고릅니다(저장 막대로 저장).");
  const cards = el("div", "cards");
  for (const m of state.models ?? []) cards.append(modelCard(m, state));
  if ((state.models ?? []).length === 0) cards.append(el("div", "note", "등록한 모델 연결이 없습니다."));
  box.append(cards);
  if (state.scope === "user") box.append(addModelForm(state));
  else box.append(el("div", "note", "워크스페이스에서는 모델을 더하지 못합니다 — '이 폴더에서 쓸 모델'로 줄이기만 합니다."));
  const projects = state.fields.find((f) => f.key === "commercial.projects");
  if (state.scope === "user" && projects !== undefined && state.folderPath !== undefined) {
    const own = formatValue(projects, scopeValue(projects, "user"));
    const listed = own.split("\n").some((p) => p.trim().toLowerCase() === state.folderPath?.toLowerCase());
    if (!listed) {
      box.append(
        button("이 폴더를 외부 모델 허용 프로젝트에 넣기", () => {
          setDraft(projects, [own, state.folderPath ?? ""].filter((x) => x.trim() !== "").join("\n"), own);
          rerender();
        }, "btn secondary small"),
      );
    }
  }
  return box;
}

function gradesSection(state: ToSettings): HTMLElement {
  const box = section("도구 등급과 승인", "코어의 정책 표(PRD 15.3)입니다 — 바꿀 수 없습니다. 모드는 채팅 입력 아래나 상태바에서 고릅니다.");
  const table = el("table", "grades");
  const head = el("tr");
  head.append(el("th", undefined, "등급"), el("th", undefined, "승인 모드"), el("th", undefined, "자동 모드"));
  table.append(head);
  for (const [grade, row] of Object.entries(state.policy ?? {})) {
    const tr = el("tr");
    tr.append(el("td", undefined, GRADE_NAME[grade] ?? grade));
    for (const mode of ["approve", "auto"] as const) tr.append(el("td", row[mode], ACTION_NAME[row[mode]] ?? row[mode]));
    table.append(tr);
  }
  if (state.policy === undefined) box.append(el("div", "note", "코어가 시작되면 보입니다."));
  else box.append(table);
  return box;
}

/** 등록 도구·MCP 서버 켜고 끄기 — 끌 도구(tools.disabled)·끌 MCP(mcp.disabled) 목록을 고친다 */
function togglesSection(state: ToSettings): HTMLElement {
  const box = section("도구 켜고 끄기", state.scope === "workspace" ? "워크스페이스는 끄기만 합니다(사용자 설정에서 끈 것은 켤 수 없음)." : "끄면 모델에 내놓지 않습니다. 저장 막대로 저장합니다.");
  const groups: Array<{ listKey: string; sourceKey: string; prop: "name" | "id"; title: string }> = [
    { listKey: "tools.disabled", sourceKey: "tools.registered", prop: "name", title: "등록 도구" },
    { listKey: "mcp.disabled", sourceKey: "mcp.servers", prop: "id", title: "MCP 서버" },
  ];
  let any = false;
  for (const g of groups) {
    const listField = state.fields.find((f) => f.key === g.listKey);
    const source = state.fields.find((f) => f.key === g.sourceKey);
    const names = namesOf(source?.value, g.prop);
    if (listField === undefined || names.length === 0) continue;
    any = true;
    const editable = editableIn(listField, state.scope, state.trusted);
    const own = formatValue(listField, scopeValue(listField, state.scope));
    const current = drafts.get(listField.key) ?? own;
    const mine = new Set(current.split("\n").filter((x) => x !== ""));
    const ownSaved = new Set(own.split("\n").filter((x) => x !== ""));
    const effective = Array.isArray(listField.value) ? (listField.value as string[]) : [];
    // 다른 범위에서 끈 것(이 범위에서는 켤 수 없다)
    const locked = new Set(effective.filter((n) => !ownSaved.has(n)));
    const row = el("div", "toggles");
    row.append(el("span", "form-label", g.title));
    for (const name of names) {
      const label = el("label", "check");
      const box2 = el("input");
      box2.type = "checkbox";
      box2.checked = !mine.has(name) && !locked.has(name);
      box2.disabled = !editable || locked.has(name);
      if (locked.has(name)) label.title = state.scope === "user" ? "워크스페이스에서 껐습니다" : "사용자 설정에서 껐습니다";
      box2.addEventListener("change", () => {
        setDraft(listField, toggleInList(drafts.get(listField.key) ?? own, name, box2.checked), own);
        rerender();
      });
      label.append(box2, el("span", undefined, name));
      row.append(label);
    }
    box.append(row);
  }
  if (!any) box.append(el("div", "note", "등록 도구·MCP 서버가 없습니다(고급 탭의 tools.registered · mcp.servers, 또는 아래 칸)."));
  return box;
}

function loginSection(state: ToSettings): HTMLElement {
  const box = section("게이트웨이 로그인", "토큰은 VS Code SecretStorage 에만 저장됩니다.");
  for (const l of state.logins) {
    const row = el("div", "field");
    row.append(el("div", "head", `${l.label} — 토큰 이름 ${l.secret}: ${l.stored ? "저장됨" : "없음"}`));
    const actions = el("div", "actions");
    actions.append(button(l.stored ? "다시 로그인" : "로그인", () => send({ type: "login", model: l.model }), "btn primary small"));
    if (l.stored) actions.append(button("로그아웃", () => send({ type: "logout", secret: l.secret }), "btn secondary small"));
    const q = state.queues?.[l.model];
    const busy = q !== undefined && !Array.isArray(q);
    const queue = button("대기열 보기", () => send({ type: "queue", model: l.model }), "btn secondary small");
    queue.disabled = busy;
    actions.append(queue);
    row.append(actions);
    if (busy) row.append(el("div", "note", "대기열을 묻는 중…"));
    else if (Array.isArray(q)) for (const line of q) row.append(el("div", "note mono", line));
    box.append(row);
  }
  return box;
}

function meter(ratio: number, warn: boolean): HTMLElement {
  const m = el("span", `meter${warn ? " warn" : ""}`);
  const fill = el("span", "fill");
  fill.style.width = `${Math.round(Math.min(1, ratio) * 100)}%`;
  m.append(fill);
  return m;
}

/** AGENTS.md 계층(루트·서브 프로젝트)과 크기 */
function agentsMdSection(state: ToSettings): HTMLElement {
  const p = state.project?.agentsMd;
  const box = section("이 폴더의 AGENTS.md", "작업마다 루트와 서브 프로젝트의 AGENTS.md 를 읽습니다. 파일 상한을 넘으면 원문 그대로 둘 절 밖은 요약해서 넣습니다.");
  if (p === undefined) {
    box.append(el("div", "note", "코어가 시작되면 보입니다."));
    return box;
  }
  const total = el("div", "limit");
  total.append(el("span", undefined, "전체"), meter(p.total / p.totalLimit, p.total > p.totalLimit), el("span", undefined, `${p.total.toLocaleString()} / ${p.totalLimit.toLocaleString()}자`));
  box.append(total);
  const list = el("div", "agents-list");
  for (const f of p.files) {
    const row = el("div", "agents-row");
    const name = el("span", "mono", f.file);
    name.title = f.languages.length === 0 ? "" : `언어: ${f.languages.join(", ")}`;
    row.append(name);
    if (f.ignored) row.append(el("span", "note", ".agentignore 대상 — 읽지 않음"));
    else if (!f.exists) {
      row.append(el("span", "note", "없음"));
      row.append(button("만들기", () => send({ type: "openAgentsMd", file: f.file }), "btn secondary small"));
    } else {
      row.append(meter(f.chars / p.fileLimit, f.chars > p.fileLimit), el("span", `note${f.chars > p.fileLimit ? " warn" : ""}`, `${f.chars.toLocaleString()} / ${p.fileLimit.toLocaleString()}자${f.chars > p.fileLimit ? " — 요약됨" : ""}`));
      row.append(button("열기", () => send({ type: "openAgentsMd", file: f.file }), "btn secondary small"));
    }
    list.append(row);
  }
  box.append(list);
  return box;
}

function mcpSection(state: ToSettings): HTMLElement {
  const box = section("MCP 서버 연결", "켠 서버를 띄워 도구 목록을 받아 봅니다(띄운 서버는 다음 작업이 그대로 씁니다).");
  const servers = namesOf(state.fields.find((f) => f.key === "mcp.servers")?.value, "id");
  if (servers.length === 0) {
    box.append(el("div", "note", "등록한 MCP 서버가 없습니다(고급 탭의 mcp.servers)."));
    return box;
  }
  const running = state.mcp !== undefined && "running" in state.mcp;
  const test = button(running ? "시험 중…" : "연결 시험", () => send({ type: "mcpTest" }), "btn secondary small");
  test.disabled = running;
  box.append(test);
  if (state.mcp !== undefined && !("running" in state.mcp)) {
    for (const sv of state.mcp.servers) {
      const row = el("div", "field");
      const ok = !sv.disabled && sv.tools.length > 0;
      row.append(el("div", `head${ok ? "" : ""}`, `${sv.disabled ? "⊘" : ok ? "✓" : "✗"} ${sv.id}${sv.disabled ? " — 꺼짐" : ` — 도구 ${sv.tools.length}개`}`));
      if (sv.tools.length > 0) row.append(el("div", "note mono", sv.tools.join(", ")));
      for (const n of sv.notices) row.append(el("div", "info error", n));
      box.append(row);
    }
  }
  return box;
}

function nexacroSection(state: ToSettings): HTMLElement | undefined {
  const n = state.project?.nexacro;
  if (n === undefined || (!n.project && !n.indexed)) return undefined;
  const box = section("넥사크로 문서 색인", "search_nexacro_docs 도구가 찾는 문서 색인입니다. 만들기·다시 만들기는 CLI 에서: codeagent nexacro index <문서 폴더>");
  if (!n.indexed) box.append(el("div", "note warn", "색인이 없습니다 — 넥사크로 작업에서 문서 찾기 도구를 싣지 않습니다."));
  else box.append(el("div", "note", `파일 ${n.files ?? 0}개 · 만든 때 ${n.createdAt?.replace("T", " ").slice(0, 16) ?? "?"}${n.roots === undefined || n.roots.length === 0 ? "" : ` · ${n.roots.join(", ")}`}`));
  return box;
}

function displaySection(state: ToSettings): HTMLElement {
  const d = state.display ?? { fontSize: "normal", wrapCode: false, reasoningOpen: false };
  const box = section("채팅 화면 표시", "이 PC 의 VS Code 에만 저장됩니다(설정 파일이 아님). 바로 바뀝니다.");
  const size = el("select", "input narrow");
  for (const [v, t] of [["small", "작게"], ["normal", "보통"], ["large", "크게"]] as const) {
    const o = el("option", undefined, t);
    o.value = v;
    o.selected = d.fontSize === v;
    size.append(o);
  }
  size.setAttribute("aria-label", "글자 크기");
  size.addEventListener("change", () => send({ type: "display", display: { ...d, fontSize: size.value as typeof d.fontSize } }));
  const row = el("div", "form-grid");
  row.append(el("label", "form-label", "글자 크기"), size);
  const check = (label: string, on: boolean, change: (v: boolean) => void): void => {
    const l = el("label", "check plain");
    const c = el("input");
    c.type = "checkbox";
    c.checked = on;
    c.addEventListener("change", () => change(c.checked));
    l.append(c, el("span", undefined, label));
    row.append(el("span"), l);
  };
  check("코드 블록·도구 출력 줄 바꿈", d.wrapCode, (v) => send({ type: "display", display: { ...d, wrapCode: v } }));
  check("모델 추론 펼쳐 두기", d.reasoningOpen, (v) => send({ type: "display", display: { ...d, reasoningOpen: v } }));
  box.append(row);
  return box;
}

function rulesSections(state: ToSettings): HTMLElement[] {
  const templates = section("AGENTS.md 템플릿", "사용자 템플릿이 없으면 내장 템플릿을 씁니다. 편집하면 사용자 설정 폴더에 파일을 만들어 엽니다.");
  for (const t of state.templates) {
    const row = el("div", "field inline");
    row.append(el("span", "key", t.name), el("span", "badge", t.overridden ? "사용자 템플릿" : "내장"), button("편집", () => send({ type: "editTemplate", name: t.name }), "btn secondary small"));
    templates.append(row);
  }
  templates.append(button("이 폴더에 AGENTS.md 만들기(파일마다 diff 승인)", () => send({ type: "initAgentsMd" }), "btn primary small"));
  const out = [templates];
  if (state.patterns.length > 0) {
    const patterns = section("넥사크로 패턴 템플릿", "넥사크로 작업에서 nexacro_pattern 도구가 꺼내는 코드 예시입니다. 편집하면 사용자 설정 폴더에 파일을 만들어 엽니다(같은 이름이면 내장을 대신합니다).");
    for (const p of state.patterns) {
      const row = el("div", "field inline");
      row.append(el("span", "key", p.name), el("span", "note", p.title), el("span", "badge", p.overridden ? "사용자 패턴" : "내장"), button("편집", () => send({ type: "editTemplate", name: p.name, kind: "nexacro-pattern" }), "btn secondary small"));
      patterns.append(row);
    }
    out.push(patterns);
  }
  return out;
}

function money(costs: Record<string, number>): string {
  const parts = Object.entries(costs).map(([c, a]) => `${a >= 1 ? a.toFixed(2) : a.toFixed(4)} ${c}`);
  return parts.length === 0 ? "—" : parts.join(" + ");
}

function usageSection(state: ToSettings): HTMLElement {
  const u = state.usage;
  const box = section("사용량", "모델 호출마다 사용자 데이터 폴더의 장부에 남긴 호출 수·토큰·비용(단가가 있는 모델만)입니다. CLI·확장·평가가 같은 장부를 씁니다.");
  if (u === undefined) {
    box.append(el("div", "note", "장부를 읽지 못했습니다(코어가 시작되면 보입니다)."));
    return box;
  }
  const months = [...new Set([...u.months, u.month])].sort().reverse();
  const pick = el("select", "input narrow");
  for (const m of months) {
    const o = el("option", undefined, m);
    o.value = m;
    o.selected = m === u.month;
    pick.append(o);
  }
  pick.setAttribute("aria-label", "달");
  pick.addEventListener("change", () => send({ type: "usage", month: pick.value }));
  box.append(pick);
  if (u.limit !== undefined) {
    const spent = u.external.costs[u.limit.currency] ?? 0;
    const ratio = Math.min(1, spent / u.limit.amount);
    const gauge = el("div", `limit${ratio >= 0.8 ? " warn" : ""}`);
    const meter = el("span", "meter");
    const fill = el("span", "fill");
    fill.style.width = `${Math.round(ratio * 100)}%`;
    meter.append(fill);
    gauge.append(el("span", undefined, "외부 모델 월 한도"), meter, el("span", undefined, `${spent.toFixed(2)} / ${u.limit.amount} ${u.limit.currency}`));
    box.append(gauge);
  }
  const table = el("table", "usage");
  const head = el("tr");
  for (const h of ["", "호출", "입력 토큰", "(캐시)", "출력 토큰", "비용"]) head.append(el("th", undefined, h));
  table.append(head);
  const line = (name: string, t: typeof u.all, cls?: string): void => {
    const tr = el("tr", cls);
    tr.append(el("td", undefined, name), el("td", "num", String(t.calls)), el("td", "num", t.promptTokens.toLocaleString()), el("td", "num", t.cachedPromptTokens.toLocaleString()), el("td", "num", t.completionTokens.toLocaleString()), el("td", "num", money(t.costs)));
    table.append(tr);
  };
  line("전체", u.all, "total");
  line("외부(상용)", u.external);
  for (const [model, t] of Object.entries(u.byModel).sort((a, b) => b[1].calls - a[1].calls)) line(model, t);
  if (u.all.calls === 0) box.append(el("div", "note", `${u.month} 에는 기록이 없습니다.`));
  else box.append(table);
  return box;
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
  const scopeButton = (scope: ToSettings["scope"], label: string): HTMLButtonElement => {
    const b = button(label, () => {
      if (drafts.size > 0 && scope !== state.scope) drafts.clear();
      send({ type: "scope", scope });
    }, state.scope === scope ? "btn primary" : "btn secondary");
    b.setAttribute("aria-pressed", String(state.scope === scope));
    return b;
  };
  scopes.append(scopeButton("user", "사용자"), scopeButton("workspace", "워크스페이스"), button("파일 열기", () => send({ type: "openFile" }), "btn secondary"));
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
  search.placeholder = "설정 찾기(이름·키·설명) — 모든 탭에서";
  search.value = query;
  search.id = "settings-search";
  search.setAttribute("aria-label", "설정 찾기");
  search.addEventListener("input", () => {
    const crossed = (query.trim() === "") !== (search.value.trim() === "");
    query = search.value;
    if (crossed && last !== undefined) {
      render(last);
      const again = document.getElementById("settings-search") as HTMLInputElement | null;
      again?.focus();
      again?.setSelectionRange(again.value.length, again.value.length);
    } else applyFilter();
  });
  top.append(search);
  const searching = query.trim() !== "";
  const tabs = el("div", "tabs");
  tabs.setAttribute("role", "tablist");
  for (const t of TABS) {
    const b = button(t.label, () => {
      tab = t.id;
      query = "";
      if (last !== undefined) render(last);
    }, `tab${!searching && tab === t.id ? " on" : ""}`);
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(!searching && tab === t.id));
    tabs.append(b);
  }
  top.append(tabs);
  if (state.error !== undefined) top.append(el("div", "info error", state.error));
  root.append(top);

  const fieldsIn = (t: SettingsTab | undefined): ToSettings["fields"] => state.fields.filter((f) => (t === undefined || tabOf(f.key) === t) && !(t === "models" && f.key === "models"));
  const genericGroups = (t: SettingsTab | undefined): void => {
    for (const { group, fields } of groupFields(fieldsIn(t))) {
      const box = el("section", "group");
      box.dataset["settings"] = "1";
      box.append(el("h2", undefined, group));
      for (const f of fields) box.append(fieldRow(f, state));
      root.append(box);
    }
  };

  if (searching) genericGroups(undefined);
  else {
    switch (tab) {
      case "models":
        root.append(modelsSection(state));
        genericGroups("models");
        break;
      case "approval":
        root.append(gradesSection(state));
        root.append(togglesSection(state));
        genericGroups("approval");
        break;
      case "rules":
        root.append(agentsMdSection(state));
        genericGroups("rules");
        root.append(...rulesSections(state));
        break;
      case "connection": {
        if (state.logins.length > 0) root.append(loginSection(state));
        root.append(mcpSection(state));
        const nx = nexacroSection(state);
        if (nx !== undefined) root.append(nx);
        genericGroups("connection");
        break;
      }
      case "advanced":
        root.append(displaySection(state));
        genericGroups("advanced");
        break;
      case "usage":
        root.append(usageSection(state));
        break;
      default:
        genericGroups(tab);
    }
  }
  const none = el("div", "note", "찾는 설정이 없습니다.");
  none.id = "no-match";
  none.hidden = true;
  if (searching) root.append(none);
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
