import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // eval/tasks 는 평가 과제의 프로젝트 내용(일부러 버그가 있다)
  { ignores: ["**/dist/**", "**/dist-webview/**", "packages/vscode/out/**", "**/node_modules/**", "vendor/**", "eval/tasks/**", "eval/results/**", "release/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: { process: "readonly", console: "readonly", URL: "readonly", fetch: "readonly" },
    },
  },
  // 확장 시험(M24)은 VS Code 확장 호스트가 require 로 싣는 CJS 파일이다
  {
    files: ["packages/vscode/e2e/**/*.cjs"],
    languageOptions: { sourceType: "commonjs", globals: { require: "readonly", exports: "writable", console: "readonly", setTimeout: "readonly", process: "readonly" } },
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
  // 시험이 띄우는 가짜 서버(Node 스크립트, MCP 가짜 서버 등)
  {
    files: ["packages/*/test/fixtures/**/*.mjs"],
    languageOptions: { sourceType: "module", globals: { console: "readonly", setTimeout: "readonly", process: "readonly" } },
  },
  // 규약 패키지는 실행 시 zod 만 쓴다(웹뷰 번들에도 들어간다) — 코어는 타입만, Node 모듈은 쓰지 않는다
  {
    files: ["packages/protocol/src/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["@codeagent/*"], allowTypeImports: true, message: "protocol 은 다른 패키지를 타입으로만 가져온다" },
            { group: ["node:*"], message: "protocol 은 Node 모듈을 쓰지 않는다" },
          ],
        },
      ],
    },
  },
  // 외부 전송 비밀값 필터(5단계 M33)·허용 판정은 순수 함수 — 파일·네트워크·프로세스를 모른다(관문 external.ts 도 마찬가지)
  {
    files: ["packages/core/src/model/redact.ts", "packages/core/src/model/external.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [{ group: ["node:*", "!node:buffer"], message: "비밀값 필터는 파일·네트워크를 모르는 순수 함수다" }] },
      ],
    },
  },
  // 확장은 코어를 import 하지 않는다(별도 프로세스, protocol 메시지로만). core/·model/ 은 VS Code 없이 시험한다
  {
    files: ["packages/vscode/src/**/*.ts"],
    ignores: ["packages/vscode/src/core/**", "packages/vscode/src/model/**", "packages/vscode/src/webview/**"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [{ group: ["@codeagent/core", "@codeagent/server", "@codeagent/cli"], message: "확장은 @codeagent/protocol 만 쓴다" }] },
      ],
    },
  },
  {
    files: ["packages/vscode/src/core/**/*.ts", "packages/vscode/src/model/**/*.ts", "packages/vscode/src/webview/**/*.ts"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [{ name: "vscode", message: "이 폴더는 VS Code 없이 시험한다 — vscode API 는 바깥 층에서" }],
          patterns: [{ group: ["@codeagent/core", "@codeagent/server", "@codeagent/cli"], message: "확장은 @codeagent/protocol 만 쓴다" }],
        },
      ],
    },
  },
);
