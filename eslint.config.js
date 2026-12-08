import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  // eval/tasks 는 평가 과제의 프로젝트 내용(일부러 버그가 있다)
  { ignores: ["**/dist/**", "**/node_modules/**", "vendor/**", "eval/tasks/**", "eval/results/**", "release/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["scripts/**/*.mjs"],
    languageOptions: {
      globals: { process: "readonly", console: "readonly", URL: "readonly", fetch: "readonly" },
    },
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
);
