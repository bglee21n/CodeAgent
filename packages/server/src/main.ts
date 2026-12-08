#!/usr/bin/env node
/**
 * codeagent-server — VS Code 확장이 띄우는 코어 프로세스(PRD 4장·15.1). stdin/stdout 은 JSON-RPC 전용이다.
 * 한 글자라도 stdout 에 섞이면 규약이 깨지므로 console 출력은 모두 stderr 로 돌린다. 작업 로그는 코어가 파일로 남긴다.
 */
import { createMessageConnection, StreamMessageReader, StreamMessageWriter } from "vscode-jsonrpc/node";
import { CoreServer } from "./server.js";

const toStderr = (...args: unknown[]): void => console.error(...args);
console.log = toStderr;
console.info = toStderr;
console.debug = toStderr;

const connection = createMessageConnection(new StreamMessageReader(process.stdin), new StreamMessageWriter(process.stdout));
let exiting = false;
new CoreServer(connection, {
  onExit: () => {
    if (exiting) return;
    exiting = true;
    // 응답(shutdown)이 나간 뒤 끝낸다
    setTimeout(() => process.exit(0), 50);
  },
});
connection.listen();
