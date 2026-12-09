// 평가용 가짜 사내 코드 서버(MCP stdio, 4단계 M31). 코드 값은 지어낸 값이라 이 도구로만 알 수 있다.
import { createInterface } from "node:readline";

const CODES = {
  ORDER_STATUS: { ORDERED: "OS-1001", PAID: "OS-2040", SHIPPED: "OS-7731", CANCELLED: "OS-9002" },
  PAY_METHOD: { CARD: "PM-11", BANK: "PM-27" },
};
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
const tools = [
  {
    name: "lookup_code",
    description: "사내 공통 코드 값을 찾는다. group(코드 묶음, 예: ORDER_STATUS)과 name(코드 이름)을 준다. name 을 빼면 묶음의 코드 이름 목록.",
    inputSchema: { type: "object", properties: { group: { type: "string" }, name: { type: "string" } }, required: ["group"] },
  },
];
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.id === undefined || msg.method === undefined) return;
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "codes", version: "1.0.0" } } });
  } else if (msg.method === "tools/list") {
    send({ jsonrpc: "2.0", id: msg.id, result: { tools } });
  } else if (msg.method === "tools/call") {
    const { group, name } = msg.params.arguments ?? {};
    const g = CODES[String(group ?? "").toUpperCase()];
    let text;
    if (g === undefined) text = `없는 코드 묶음: ${group}. 묶음: ${Object.keys(CODES).join(", ")}`;
    else if (name === undefined || name === "") text = `${group}: ${Object.keys(g).join(", ")}`;
    else text = g[String(name).toUpperCase()] === undefined ? `${group} 에 ${name} 없음` : `${group}.${String(name).toUpperCase()} = ${g[String(name).toUpperCase()]}`;
    send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } });
  } else if (msg.method === "ping") {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  } else {
    send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "없는 메서드" } });
  }
});
