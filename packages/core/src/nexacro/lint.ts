/**
 * 넥사크로17 결정론적 린트(4단계 M28, PRD 8장) — 파일·모델을 모르는 순수 함수. 글(xfdl) → 진단 목록.
 * 문서 없이 할 수 있는 규칙부터: XML 형식, id 중복, 바인딩 Dataset·열, 이벤트 함수. 컴포넌트·속성 이름 규칙은
 * 목록(M29 색인 만들기가 문서에서 뽑는다)이 있을 때만이고 경고다.
 * 진단 메시지에는 줄 번호를 넣지 않는다 — 작업 전후 비교(새 진단만 실패)가 메시지로 센다.
 */
import { childrenNamed, parseXml, type XmlAttr, type XmlElement } from "./xml.js";

export type NexacroRule = "xml" | "duplicate-id" | "dataset-missing" | "bind-column" | "event-function" | "component-name";

export interface NexacroDiagnostic {
  rule: NexacroRule;
  severity: "error" | "warning";
  line: number;
  column: number;
  message: string;
}

export interface NexacroLintResult {
  diagnostics: NexacroDiagnostic[];
  /** 돌지 않은 규칙 등 알림(실패 아님) */
  notes: string[];
}

/** 컴포넌트 태그 → 아는 속성 이름(M29 가 문서에서 뽑는다) */
export type ComponentCatalog = ReadonlyMap<string, ReadonlySet<string>>;

export interface NexacroLintOptions {
  catalog?: ComponentCatalog;
}

/** 컴포넌트가 아니라 컴포넌트 안의 구조인 요소(이 아래는 컴포넌트 범위로 보지 않는다) */
const STRUCTURE = new Set(["Formats", "Format", "Columns", "Column", "Rows", "Row", "Band", "Cell", "Layouts", "Layout", "Contents", "Items", "Item"]);
/**
 * 모든 컴포넌트가 갖는 배치·공통 속성 — 문서가 컴포넌트마다 적지 않는 일이 많아(모의 설치에서 경고 15개 중 14개가
 * 이것이었다) 목록 대조에서 늘 받는다(M31)
 */
const COMMON_ATTRS = new Set([
  "id", "taborder", "tabstop", "left", "top", "right", "bottom", "width", "height",
  "minwidth", "maxwidth", "minheight", "maxheight", "positionstep", "layoutorder",
  "visible", "enable", "cssclass", "tooltiptext", "text", "font", "color", "background", "border",
]);
/** 함수 이름이 아니라 식일 수 있는 이벤트 값은 보지 않는다 */
const FUNCTION_NAME = /^(?:this\.)?([A-Za-z_$][\w$]*)$/;

interface Scope {
  /** 이 범위의 컴포넌트(직속) */
  components: XmlElement[];
}

function attr(e: XmlElement, name: string): XmlAttr | undefined {
  return e.attrs.get(name);
}

/** Layouts > Layout 마다 컴포넌트 범위 하나, 컴포넌트 안 Layouts·구조 아닌 자식 요소는 그 컴포넌트의 범위 */
function collectScopes(owner: XmlElement, scopes: Scope[], all: XmlElement[]): void {
  for (const layouts of childrenNamed(owner, "Layouts")) {
    for (const layout of childrenNamed(layouts, "Layout")) {
      const components = layout.children.filter((c) => !STRUCTURE.has(c.name));
      scopes.push({ components });
      for (const c of components) {
        all.push(c);
        descend(c, scopes, all);
      }
    }
  }
}

function descend(component: XmlElement, scopes: Scope[], all: XmlElement[]): void {
  collectScopes(component, scopes, all);
  // Tab > Tabpage 처럼 Layouts 없이 바로 든 자식 컴포넌트
  const direct = component.children.filter((c) => !STRUCTURE.has(c.name) && /^[A-Z]/.test(c.name));
  if (direct.length > 0) {
    scopes.push({ components: direct });
    for (const c of direct) {
      all.push(c);
      descend(c, scopes, all);
    }
  }
}

function* descendants(e: XmlElement): Generator<XmlElement> {
  for (const c of e.children) {
    yield c;
    yield* descendants(c);
  }
}

export function lintXfdl(source: string, options: NexacroLintOptions = {}): NexacroLintResult {
  const diagnostics: NexacroDiagnostic[] = [];
  const notes: string[] = [];
  const parsed = parseXml(source);
  if (!parsed.ok) {
    diagnostics.push({ rule: "xml", severity: "error", line: parsed.error.line, column: parsed.error.column, message: `XML 형식 오류: ${parsed.error.message}` });
    return { diagnostics, notes };
  }
  const root = parsed.root;
  const form = root.name === "Form" ? root : childrenNamed(root, "Form")[0];
  if (form === undefined) {
    notes.push(`<Form> 이 없어 폼 규칙을 건너뛰었다(최상위 요소 <${root.name}>)`);
    return { diagnostics, notes };
  }
  const add = (rule: NexacroRule, severity: NexacroDiagnostic["severity"], at: { line: number; column: number }, message: string): void => {
    diagnostics.push({ rule, severity, line: at.line, column: at.column, message });
  };

  // 컴포넌트 범위와 Dataset
  const scopes: Scope[] = [];
  const components: XmlElement[] = [];
  collectScopes(form, scopes, components);
  const objects = childrenNamed(form, "Objects").flatMap((o) => o.children);
  const datasets = new Map<string, Set<string>>();
  for (const o of objects) {
    const id = attr(o, "id")?.value;
    if (o.name !== "Dataset" || id === undefined) continue;
    const columns = new Set<string>();
    for (const info of childrenNamed(o, "ColumnInfo")) {
      for (const c of info.children) {
        const cid = attr(c, "id")?.value;
        if ((c.name === "Column" || c.name === "ConstColumn") && cid !== undefined) columns.add(cid);
      }
    }
    datasets.set(id, columns);
  }

  // 2. id 중복(같은 범위 안, Objects 안)
  for (const list of [...scopes.map((s) => s.components), objects]) {
    const seen = new Set<string>();
    for (const c of list) {
      const id = attr(c, "id");
      if (id === undefined) continue;
      if (seen.has(id.value)) add("duplicate-id", "error", id, `id "${id.value}" 가 같은 범위에 두 번 있다(<${c.name}>)`);
      seen.add(id.value);
    }
  }

  // 3·4. Dataset 과 바인딩 열
  const checkDataset = (owner: XmlElement, a: XmlAttr | undefined, what: string, severity: NexacroDiagnostic["severity"]): Set<string> | undefined => {
    if (a === undefined || a.value === "") return undefined;
    // @ 로 시작하면 애플리케이션 전역 Dataset — 이 폼에서 알 수 없다
    if (a.value.startsWith("@")) return undefined;
    const columns = datasets.get(a.value);
    if (columns === undefined) add("dataset-missing", severity, a, `${what} 의 Dataset "${a.value}" 가 <Objects> 에 없다(<${owner.name}>)`);
    return columns;
  };
  for (const c of components) {
    const cid = attr(c, "id")?.value ?? "(id 없음)";
    const columns = checkDataset(c, attr(c, "binddataset"), `${cid}.binddataset`, "error");
    // 콤보 등의 목록 Dataset 은 전역일 수 있어 경고
    checkDataset(c, attr(c, "innerdataset"), `${cid}.innerdataset`, "warning");
    if (columns === undefined) continue;
    const dsName = attr(c, "binddataset")?.value ?? "";
    for (const cell of descendants(c)) {
      if (cell.name !== "Cell") continue;
      for (const [name, a] of cell.attrs) {
        const m = /^bind:(.*)$/.exec(a.value);
        if (m === null) continue;
        const col = (m[1] ?? "").trim();
        if (!columns.has(col)) add("bind-column", "error", a, `${cid} 의 셀 ${name}="bind:${col}" — Dataset "${dsName}" 에 열 "${col}" 이 없다`);
      }
    }
  }
  for (const item of childrenNamed(form, "Bind").flatMap((b) => childrenNamed(b, "BindItem"))) {
    const itemId = attr(item, "id")?.value ?? "(id 없음)";
    const columns = checkDataset(item, attr(item, "datasetid"), `BindItem ${itemId}`, "error");
    const col = attr(item, "columnid");
    if (columns !== undefined && col !== undefined && !columns.has(col.value)) {
      add("bind-column", "error", col, `BindItem ${itemId}(${attr(item, "compid")?.value ?? "?"}) 의 columnid "${col.value}" 가 Dataset "${attr(item, "datasetid")?.value ?? ""}" 에 없다`);
    }
  }

  // 5. 이벤트 함수
  const scriptsEls = childrenNamed(form, "Script");
  if (scriptsEls.some((s) => s.attrs.has("src") || s.attrs.has("url"))) {
    notes.push("Script 가 외부 파일이라 이벤트 함수 규칙을 건너뛰었다");
  } else {
    const script = scriptsEls.map((s) => s.text).join("\n");
    const defined = new Set<string>();
    for (const m of script.matchAll(/\bthis\s*\.\s*([A-Za-z_$][\w$]*)\s*=/g)) if (m[1] !== undefined) defined.add(m[1]);
    for (const m of script.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)\s*\(/g)) if (m[1] !== undefined) defined.add(m[1]);
    // include 한 파일에 함수가 있을 수 있다 — 그때는 경고
    const includes = /^\s*include\s+["']/m.test(script);
    for (const e of [form, ...components]) {
      for (const [name, a] of e.attrs) {
        if (!/^on[a-z]+$/.test(name) || a.value.trim() === "") continue;
        const m = FUNCTION_NAME.exec(a.value.trim());
        if (m === null || m[1] === undefined || defined.has(m[1])) continue;
        const owner = e === form ? "Form" : (attr(e, "id")?.value ?? `<${e.name}>`);
        add("event-function", includes ? "warning" : "error", a, `${owner}.${name} 의 함수 "${m[1]}" 가 <Script> 에 없다${includes ? "(include 한 파일에 있을 수 있다)" : ""}`);
      }
    }
  }

  // 6. 컴포넌트·속성 이름(목록이 있을 때만, 경고)
  const catalog = options.catalog;
  if (catalog === undefined) {
    notes.push("컴포넌트·속성 목록이 없어 이름 규칙을 건너뛰었다(넥사크로 문서 색인을 만들면 돈다)");
  } else {
    for (const c of components) {
      const known = catalog.get(c.name);
      if (known === undefined) {
        add("component-name", "warning", c, `컴포넌트 <${c.name}> 이 목록에 없다(사용자 정의 컴포넌트일 수 있다)`);
        continue;
      }
      for (const [name, a] of c.attrs) {
        if (!known.has(name) && !COMMON_ATTRS.has(name)) add("component-name", "warning", a, `<${c.name}> 의 속성 ${name} 이 목록에 없다`);
      }
    }
  }

  diagnostics.sort((a, b) => a.line - b.line || a.column - b.column);
  return { diagnostics, notes };
}

/**
 * 작업 전 진단과 비교해 새로 생긴 것만: (규칙·메시지) 묶음으로 센다(줄 번호는 편집으로 밀린다).
 */
export function newDiagnostics(before: readonly NexacroDiagnostic[], after: readonly NexacroDiagnostic[]): NexacroDiagnostic[] {
  const key = (d: NexacroDiagnostic): string => `${d.rule}\u0000${d.message}`;
  const left = new Map<string, number>();
  for (const d of before) left.set(key(d), (left.get(key(d)) ?? 0) + 1);
  return after.filter((d) => {
    const n = left.get(key(d)) ?? 0;
    if (n > 0) {
      left.set(key(d), n - 1);
      return false;
    }
    return true;
  });
}

export function formatNexacroDiagnostic(path: string, d: NexacroDiagnostic): string {
  return `${path}:${d.line}:${d.column} [${d.severity}] ${d.rule}: ${d.message}`;
}
