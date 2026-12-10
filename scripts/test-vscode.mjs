#!/usr/bin/env node
/**
 * 확장 시험(3단계 계획 M24): 설치된 VS Code(Code.exe)로 확장을 개발 모드로 띄워 packages/vscode/e2e/suite.cjs 를 돌린다.
 *   npm run build:vscode && npm run test:vscode
 *   npm run test:vscode -- --extension <설치된 확장 폴더>   반입 모의 설치본을 그대로 시험(VSIX 를 설치한 폴더)
 *   npm run test:vscode -- --real   가짜 서버 없이 기본 모델(로컬 Ollama)로 작은 버그 하나(diff 승인·검증·되돌리기)와 넥사크로 화면 하나(린트 검증)
 * VS Code 를 내려받지 않는다(2026-12-09 결정) — CODEAGENT_VSCODE 또는 흔한 설치 위치에서 찾는다.
 * 사용자 데이터·확장 폴더·CODEAGENT_HOME 은 임시 폴더로 격리하고, 모델은 이 스크립트가 띄운 가짜 서버다.
 */
import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const at = process.argv.indexOf("--extension");
const ext = at > 0 && process.argv[at + 1] !== undefined ? path.resolve(process.argv[at + 1]) : path.join(repo, "packages", "vscode");
const suite = path.join(repo, "packages", "vscode", "e2e", "suite.cjs");

const candidates = [
  process.env.CODEAGENT_VSCODE,
  path.join(process.env.LOCALAPPDATA ?? "", "Programs", "Microsoft VS Code", "Code.exe"),
  path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Microsoft VS Code", "Code.exe"),
  "D:\\App\\Microsoft VS Code\\Code.exe",
].filter((p) => p !== undefined && p !== "");
const code = candidates.find((p) => existsSync(p));
if (code === undefined) {
  console.error(`설치된 VS Code 를 찾지 못했습니다(내려받지 않습니다). CODEAGENT_VSCODE 에 Code.exe 경로를 주세요.\n찾아본 곳: ${candidates.join(", ")}`);
  process.exit(2);
}
if (!existsSync(path.join(ext, "out", "extension.cjs")) || !existsSync(path.join(ext, "out", "server.mjs"))) {
  console.error("확장 번들이 없습니다 — 먼저 npm run build:vscode");
  process.exit(2);
}

// 가짜 모델: 계획 → edit_file 호출 → 끝 답(모자라면 마지막을 되풀이)
const sse = (delta, finish) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\ndata: [DONE]\n\n`;
const script = [
  sse({ content: "1. a.txt 를 고친다" }, "stop"),
  sse({ tool_calls: [{ index: 0, id: "c1", function: { name: "edit_file", arguments: JSON.stringify({ path: "a.txt", old_text: "hello", new_text: "hi" }) } }] }, "tool_calls"),
  sse({ content: "a.txt 의 hello 를 hi 로 고쳤습니다." }, "stop"),
];
// 두 번째 작업(지시에 [lsp], 4단계 M27): 진단 → 정의 → 참조 → 오류를 만드는 편집(편집 뒤 진단) → 끝
const call = (id, name, args) => sse({ tool_calls: [{ index: 0, id, function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
const lspScript = [
  sse({ content: "1. 진단·정의·참조를 본다" }, "stop"),
  call("l1", "diagnostics", { paths: ["src/bad.ts", "src/main.ts"] }),
  call("l2", "find_definition", { path: "src/main.ts", line: 2, symbol: "greet" }),
  call("l3", "find_references", { path: "src/lib.ts", line: 1, symbol: "greet" }),
  call("l4", "edit_file", { path: "src/lib.ts", old_text: "return `hi ${name}`;", new_text: "return name * 2;" }),
  sse({ content: "확인했습니다." }, "stop"),
];
// 세 번째 작업(지시에 [rule], 4단계 M30): 계획 → 끝. 끝난 뒤 규칙 후보 추출 요청에는 JSON 하나
const ruleScript = [sse({ content: "1. a.txt 를 읽는다" }, "stop"), sse({ content: "읽었습니다." }, "stop")];
const ruleAnswer = sse({ content: JSON.stringify({ rules: [{ sentence: 1, persistent: true, scope: ".", heading: "커밋 규칙", rule: "커밋 메시지는 한국어로 쓴다", conflict: "" }] }) }, "stop");
// 인라인 편집(UI 채팅 3단계): 고른 4줄 중 첫 줄·끝 줄을 바꾼 답(묶음 2개)
const inlineAnswer = sse({ content: "```text\nONE\ntwo\nthree\nFOUR\n```" }, "stop");
let served = 0;
let lspServed = 0;
let ruleServed = 0;
const model = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.method !== "POST") {
      res.writeHead(404).end();
      return;
    }
    const text = Buffer.concat(chunks).toString("utf8");
    const lsp = text.includes("[lsp]");
    const body = text.includes("인라인 편집기")
      ? inlineAnswer
      : text.includes('\\"persistent\\"')
      ? ruleAnswer
      : text.includes("[rule]")
        ? ruleScript[Math.min(ruleServed++, ruleScript.length - 1)]
        : lsp
          ? lspScript[Math.min(lspServed++, lspScript.length - 1)]
          : script[Math.min(served, script.length - 1)];
    served++;
    res.writeHead(200, { "content-type": "text/event-stream" }).end(body);
  });
});
// --real: 가짜 서버 없이 기본 모델 연결(local-gemma → 로컬 Ollama gemma4:e4b)로 작은 Node 버그 하나
const real = process.argv.includes("--real");
if (!real) await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
const baseUrl = real ? "" : `http://127.0.0.1:${model.address().port}/v1`;

const base = mkdtempSync(path.join(tmpdir(), "codeagent-vscode-e2e-"));
const home = path.join(base, "home");
const project = path.join(base, "project");
mkdirSync(path.join(home, "config"), { recursive: true });
mkdirSync(project);
if (real) {
  writeFileSync(path.join(project, "calc.js"), "function add(a, b) {\n  return a - b;\n}\n\nmodule.exports = { add };\n");
  writeFileSync(path.join(project, "test.js"), 'const assert = require("node:assert");\nconst { add } = require("./calc.js");\nassert.strictEqual(add(2, 3), 5);\nconsole.log("ok");\n');
  writeFileSync(path.join(project, "package.json"), `${JSON.stringify({ name: "calc", version: "1.0.0", scripts: { test: "node test.js" } }, null, 2)}\n`);
  // 넥사크로 화면(4단계 M31): 평가 과제 nexacro-button-text 의 스냅샷을 ui/ 서브 프로젝트로
  cpSync(path.join(repo, "eval", "tasks", "nexacro-button-text", "repo"), path.join(project, "ui"), { recursive: true });
  writeFileSync(path.join(home, "config", "settings.json"), "{}\n");
} else {
  writeFileSync(path.join(project, "a.txt"), "hello\n");
  // LSP 도구(M27): VS Code 내장 TypeScript 언어 기능이 답한다
  mkdirSync(path.join(project, "src"));
  writeFileSync(path.join(project, "tsconfig.json"), `${JSON.stringify({ compilerOptions: { strict: true, target: "es2022", module: "commonjs" }, include: ["src"] })}\n`);
  writeFileSync(path.join(project, "src", "lib.ts"), "export function greet(name: string): string {\n  return `hi ${name}`;\n}\n");
  writeFileSync(path.join(project, "src", "main.ts"), 'import { greet } from "./lib";\nconsole.log(greet("x"));\nexport const again = greet("y");\n');
  writeFileSync(path.join(project, "src", "bad.ts"), 'export const n: number = "x";\n');
  writeFileSync(path.join(project, "inline.txt"), "one\ntwo\nthree\nfour\n");
  writeFileSync(
    path.join(home, "config", "settings.json"),
    JSON.stringify({
      models: [{ id: "local-gemma", baseUrl, model: "fake", profile: "gemma-small", external: false }],
      retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 },
    }),
  );
}

const env = { ...process.env, CODEAGENT_HOME: home, ...(real ? { CODEAGENT_E2E_REAL: "1" } : {}) };
for (const key of Object.keys(env)) if (key.startsWith("ELECTRON_") || key.startsWith("VSCODE_")) delete env[key];

console.log(`VS Code: ${code}\n확장: ${ext}\n임시 폴더: ${base}`);
const started = Date.now();
const child = spawn(
  code,
  [
    project,
    `--extensionDevelopmentPath=${ext}`,
    `--extensionTestsPath=${suite}`,
    `--user-data-dir=${path.join(base, "user-data")}`,
    `--extensions-dir=${path.join(base, "extensions")}`,
    "--disable-extensions",
    "--disable-workspace-trust",
    "--skip-welcome",
    "--skip-release-notes",
    "--disable-gpu",
    "--new-window",
  ],
  { env, stdio: ["ignore", "pipe", "pipe"] },
);
const show = (chunk) => {
  for (const line of String(chunk).split(/\r?\n/)) {
    // 확장 호스트의 잡음(GPU·업데이트·텔레메트리)은 빼고 시험 출력만
    if (/^\s*(✓|×|코어|AssertionError|Error|at |\s{2,}\S)/.test(line) || line.includes("CodeAgent")) console.log(line);
  }
};
child.stdout.on("data", show);
child.stderr.on("data", show);
const exitCode = await new Promise((resolve) => child.on("exit", (c) => resolve(c ?? 1)));
if (!real) model.close();
console.log(`${exitCode === 0 ? "통과" : "실패"} — ${((Date.now() - started) / 1000).toFixed(1)} 초${real ? ", 실제 모델" : `, 모델 요청 ${served}회`}`);
if (exitCode === 0) rmSync(base, { recursive: true, force: true });
else console.log(`실패 기록을 남겼습니다: ${base}`);
process.exit(exitCode);
