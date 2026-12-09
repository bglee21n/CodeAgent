// 시험용 가짜 MCP 서버(stdio, 줄 단위 JSON-RPC). 동작은 환경변수 FAKE_MCP_MODE 로 고른다:
//   normal(기본) · bad_version · no_tools · crash_on_call · stdout_noise
// 도구: echo(readOnlyHint), fail(isError), whoami(작업 폴더·인자·FAKE_TOKEN), sleep(오래 걸림), crash(종료), image(텍스트 아닌 내용)
import { createInterface } from "node:readline";

const mode = process.env.FAKE_MCP_MODE ?? "normal";
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
let pingAnswered = false;

if (mode === "stdout_noise") process.stdout.write("서버 시작 로그(규약 밖)\n");

const tools = [
  { name: "echo", description: "받은 글을 돌려준다", inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] }, annotations: { readOnlyHint: true } },
  { name: "fail", description: "늘 실패한다", inputSchema: { type: "object", properties: {} } },
  { name: "whoami", description: "작업 폴더·인자·토큰 환경변수", inputSchema: { type: "object" } },
  { name: "sleep", description: "오래 걸린다", inputSchema: { type: "object", properties: {} } },
  { name: "crash", description: "서버가 끝난다", inputSchema: { type: "object", properties: {} } },
  { name: "image", description: "그림을 돌려준다", inputSchema: { type: "object", properties: {} } },
  { name: "bad name!", description: "이름 규칙 위반", inputSchema: { type: "object" } },
];

createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  if (msg.method === undefined) {
    // 클라이언트의 응답(우리가 보낸 ping)
    if (msg.id === "srv-ping" && msg.result !== undefined) pingAnswered = true;
    return;
  }
  if (msg.id === undefined) return; // 알림
  switch (msg.method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: mode === "bad_version" ? "1999-01-01" : msg.params.protocolVersion,
          capabilities: mode === "no_tools" ? {} : { tools: {} },
          serverInfo: { name: "fake", version: "1" },
        },
      });
      // 서버 → 클라이언트 요청: ping 은 답해야 하고 sampling 은 거절돼야 한다
      send({ jsonrpc: "2.0", id: "srv-ping", method: "ping" });
      send({ jsonrpc: "2.0", id: "srv-sample", method: "sampling/createMessage", params: {} });
      return;
    case "tools/list":
      if (msg.params?.cursor === undefined) send({ jsonrpc: "2.0", id: msg.id, result: { tools: tools.slice(0, 3), nextCursor: "p2" } });
      else send({ jsonrpc: "2.0", id: msg.id, result: { tools: tools.slice(3) } });
      return;
    case "tools/call": {
      const { name, arguments: args } = msg.params;
      if (mode === "crash_on_call" || name === "crash") process.exit(3);
      const reply = (content, isError) => send({ jsonrpc: "2.0", id: msg.id, result: { content, ...(isError ? { isError } : {}) } });
      if (name === "echo") return reply([{ type: "text", text: `echo: ${args.text} (ping ${pingAnswered ? "ok" : "no"})` }]);
      if (name === "fail") return reply([{ type: "text", text: "일부러 실패" }], true);
      if (name === "whoami") return reply([{ type: "text", text: JSON.stringify({ cwd: process.cwd(), argv: process.argv.slice(2), token: process.env.FAKE_TOKEN ?? null, pid: process.pid }) }]);
      if (name === "sleep") return setTimeout(() => reply([{ type: "text", text: "늦은 답" }]), 30000);
      if (name === "image") return reply([{ type: "image", data: "AAAA", mimeType: "image/png" }, { type: "text", text: "설명" }]);
      return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `없는 도구: ${name}` } });
    }
    default:
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "없는 메서드" } });
  }
});
