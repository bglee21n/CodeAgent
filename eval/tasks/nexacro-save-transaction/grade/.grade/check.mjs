import { FakeDataset, check, read, runForm, section, tags } from "./nx.mjs";
const xml = read("Base/EmpList.xfdl");
const p = [];
const btn = tags(section(xml, "Layout") ?? "", "Button").find((b) => b.id === "btn_save");
if (btn === undefined) p.push("Layout 에 Button btn_save 없음");
else if (btn.onclick === undefined) p.push("btn_save 에 onclick 없음");
else {
  let form;
  try {
    form = runForm(xml, [new FakeDataset("ds_emp", [{ EMP_NO: "1" }])]);
  } catch (error) {
    p.push(`Script 실행 오류: ${error.message}`);
  }
  if (form !== undefined) {
    const handler = form[btn.onclick];
    if (typeof handler !== "function") p.push(`이벤트 함수 ${btn.onclick} 없음`);
    else {
      handler.call(form, {}, {});
      const t = form.calls.transaction.find((a) => a[0] === "save");
      if (t === undefined) p.push("save 트랜잭션을 부르지 않았다");
      else {
        if (t[1] !== "svc::emp/save.do") p.push(`url: ${t[1]}`);
        if (String(t[2]).replace(/\s/g, "") !== "ds_emp=ds_emp:U") p.push(`보내는 데이터셋: ${t[2]} (바뀐 행만이면 ds_emp=ds_emp:U)`);
        if (String(t[3] ?? "").trim() !== "") p.push(`받는 데이터셋: ${t[3]}`);
        if (t[5] !== "fn_callback") p.push(`콜백: ${t[5]}`);
      }
    }
    if (typeof form.btn_search_onclick !== "function") p.push("btn_search_onclick 이 사라졌다");
  }
}
check(p);
