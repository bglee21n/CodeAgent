#!/usr/bin/env node
/**
 * 채팅 웹뷰 화면 점검(3단계 계획 M19·M24): 웹뷰 스크립트·CSS 를 VS Code 없이 브라우저로 띄운다.
 *   npm run build:vscode && node scripts/webview-preview.mjs   → http://127.0.0.1:5199/?theme=dark|light|hc (설정 화면: /settings)
 * 127.0.0.1 에만 연다.
 */
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "packages", "vscode");
const files = {
  "/": [path.join(ext, "dev", "chat-preview.html"), "text/html; charset=utf-8"],
  "/chat.css": [path.join(ext, "media", "chat.css"), "text/css; charset=utf-8"],
  "/chat.js": [path.join(ext, "out", "webview", "chat.js"), "text/javascript; charset=utf-8"],
  "/settings": [path.join(ext, "dev", "settings-preview.html"), "text/html; charset=utf-8"],
  "/settings.css": [path.join(ext, "media", "settings.css"), "text/css; charset=utf-8"],
  "/settings.js": [path.join(ext, "out", "webview", "settings.js"), "text/javascript; charset=utf-8"],
};
const port = Number(process.env.PORT ?? 5199);
createServer((req, res) => {
  const entry = files[new URL(req.url ?? "/", "http://x").pathname];
  if (entry === undefined) {
    res.writeHead(404).end();
    return;
  }
  try {
    res.writeHead(200, { "content-type": entry[1], "cache-control": "no-store" }).end(readFileSync(entry[0]));
  } catch (error) {
    res.writeHead(500).end(String(error));
  }
}).listen(port, "127.0.0.1", () => console.log(`http://127.0.0.1:${port}/`));
