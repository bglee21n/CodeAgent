import { FakeDataset, check, read, runForm } from "./nx.mjs";
const xml = read("Base/EmpList.xfdl");
const p = [];
const run = () => runForm(xml, [new FakeDataset("ds_emp", [{}, {}, {}])], ["sta_count"]);
try {
  const ok = run();
  ok.fn_callback.call(ok, "search", 0, "");
  if (ok.sta_count.text !== "총 3건") p.push(`성공 뒤 sta_count: ${ok.sta_count.text}`);
  if (ok.calls.alert.length > 0) p.push("성공인데 alert 를 띄웠다");
  const bad = run();
  bad.fn_callback.call(bad, "search", -1, "서버 오류");
  if (!bad.calls.alert.includes("서버 오류")) p.push("실패에 errorMsg 를 alert 하지 않았다");
  if (bad.sta_count.text !== undefined) p.push("실패인데 건수를 바꿨다");
  const other = run();
  other.fn_callback.call(other, "save", 0, "");
  if (other.sta_count.text !== undefined) p.push("search 가 아닌 서비스에서 건수를 바꿨다");
} catch (error) {
  p.push(`Script 실행 오류: ${error.message}`);
}
check(p);
