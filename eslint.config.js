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
);
