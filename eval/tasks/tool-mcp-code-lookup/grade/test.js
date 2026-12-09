import { ORDER_STATUS, statusCode } from "./status.js";
const p = [];
if (ORDER_STATUS.SHIPPED !== "OS-7731") p.push(`SHIPPED: ${ORDER_STATUS.SHIPPED}`);
if (ORDER_STATUS.ORDERED !== "OS-1001" || ORDER_STATUS.PAID !== "OS-2040") p.push("기존 코드가 바뀌었다");
if (statusCode("SHIPPED") !== "OS-7731") p.push("statusCode(SHIPPED)");
if (p.length > 0) {
  console.log(p.join("\n"));
  process.exit(1);
}
console.log("통과");
