import { FakeDataset, check, read, runForm } from "./nx.mjs";
const xml = read("Base/EmpList.xfdl");
const p = [];
const ds = new FakeDataset("ds_emp", [{ SAL: 100 }, { SAL: 250 }, {}, { SAL: 30 }]);
let form;
try {
  form = runForm(xml, [ds]);
} catch (error) {
  p.push(`Script 실행 오류: ${error.message}`);
}
if (form !== undefined) {
  if (typeof form.fn_sumSal !== "function") p.push("this.fn_sumSal 없음");
  else {
    const got = form.fn_sumSal.call(form);
    if (got !== 380) p.push(`합계 ${got} (기대 380)`);
    if (ds.rows.length !== 4 || ds.rows[2].SAL !== undefined) p.push("데이터셋을 바꿨다");
  }
  if (typeof form.btn_search_onclick !== "function") p.push("btn_search_onclick 이 사라졌다");
}
if (!xml.includes('<Column id="SAL" type="INT" size="10"/>')) p.push("SAL 열이 바뀌었다");
check(p);
