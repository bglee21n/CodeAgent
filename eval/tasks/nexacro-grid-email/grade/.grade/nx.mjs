// 넥사크로 평가 채점 도우미(4단계 M31): 실제 Nexacro 런타임 없이 xfdl 의 구조를 보고 Script 를 가짜 폼에서 돌린다.
// 가짜 Dataset·폼은 합성 문서(eval/retrieval/nexacro/docs)에 적은 API 만 흉내 낸다.
import { readFileSync } from "node:fs";
import vm from "node:vm";

export function read(file) {
  return readFileSync(file, "utf8").replace(/^\uFEFF/, "");
}

/** 태그(이름)의 속성 묶음 목록 — 정규식으로 충분한 단순 xfdl 만 */
export function tags(xml, name) {
  const out = [];
  const re = new RegExp(`<${name}\\b([^>]*?)/?>`, "g");
  for (const m of xml.matchAll(re)) {
    const attrs = {};
    for (const a of m[1].matchAll(/([A-Za-z_:][\w:.-]*)\s*=\s*"([^"]*)"/g)) attrs[a[1]] = a[2];
    out.push(attrs);
  }
  return out;
}

/** 시작·끝 태그 사이 글(첫 번째) */
export function section(xml, name, id) {
  const open = id === undefined ? new RegExp(`<${name}\\b[^>]*>`) : new RegExp(`<${name}\\b[^>]*\\bid="${id}"[^>]*>`);
  const m = open.exec(xml);
  if (m === null) return undefined;
  const end = xml.indexOf(`</${name}>`, m.index);
  return end < 0 ? undefined : xml.slice(m.index, end);
}

export function script(xml) {
  const m = /<Script\b[^>]*><!\[CDATA\[([\s\S]*?)\]\]><\/Script>/.exec(xml);
  return m === null ? "" : m[1];
}

export class FakeDataset {
  constructor(id, rows) {
    this.id = id;
    this.rows = rows.map((r) => ({ ...r }));
    this.filterExpr = undefined;
  }
  getRowCount() {
    return this.rows.length;
  }
  get rowcount() {
    return this.rows.length;
  }
  getColumn(row, col) {
    return this.rows[row]?.[col];
  }
  setColumn(row, col, value) {
    if (this.rows[row] === undefined) return false;
    this.rows[row][col] = value;
    return true;
  }
  addRow() {
    this.rows.push({});
    return this.rows.length - 1;
  }
  filter(expr) {
    this.filterExpr = expr;
    return true;
  }
}

export class FakeComponent {
  constructor(id) {
    this.id = id;
    this.text = undefined;
    this.value = undefined;
  }
  set_text(v) {
    this.text = v;
  }
  set_value(v) {
    this.value = v;
  }
}

/** Script 를 가짜 폼(this)에서 돌린다. calls: transaction·alert 기록 */
export function runForm(xml, datasets, components = []) {
  const form = { calls: { transaction: [], alert: [] } };
  for (const ds of datasets) form[ds.id] = ds;
  for (const id of components) form[id] = new FakeComponent(id);
  form.transaction = (...args) => form.calls.transaction.push(args);
  form.alert = (msg) => form.calls.alert.push(String(msg));
  const context = vm.createContext({ trace() {}, nexacro: {}, parseInt, parseFloat, Number, String, Math, isNaN });
  vm.runInContext(`(function(){${script(xml)}\n})`, context, { timeout: 2000 }).call(form);
  return form;
}

export function check(problems) {
  if (problems.length === 0) {
    console.log("통과");
    process.exit(0);
  }
  for (const p of problems) console.log(`실패: ${p}`);
  process.exit(1);
}
