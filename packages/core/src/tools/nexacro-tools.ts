/**
 * 넥사크로 도구(4단계 M28): nexacro_lint(path) — 모델이 편집 전·후에 부르는 결정론적 린트(등급 read).
 * 넥사크로 서브 프로젝트가 있을 때만 싣는다. 검증 단계의 검사기와 달리 원래 있던 진단도 모두 보여 준다.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { z } from "zod";
import { PathError } from "../fs/project-fs.js";
import { decodeText } from "../fs/text.js";
import { formatNexacroDiagnostic, lintXfdl } from "../nexacro/lint.js";
import type { Classification } from "../policy/grades.js";
import { fail, type AgentTool } from "./types.js";

const LintInput = z.strictObject({ path: z.string().describe("프로젝트 기준 .xfdl 경로") });

export const nexacroLintTool: AgentTool<z.infer<typeof LintInput>> = {
  name: "nexacro_lint",
  description: "넥사크로 화면(.xfdl)을 검사한다: XML 형식, id 중복, 바인딩 Dataset·열, 이벤트 함수. 고친 뒤 확인하거나 고치기 전에 문제를 찾을 때 쓴다.",
  input: LintInput,
  classify: (input): Classification => ({ grade: "read", paths: [input.path] }),
  run: (input, ctx) => {
    let file;
    try {
      file = ctx.fs.resolve(input.path, "read");
    } catch (error) {
      if (error instanceof PathError) return Promise.resolve(fail(error.message));
      throw error;
    }
    if (!file.rel.toLowerCase().endsWith(".xfdl")) return Promise.resolve(fail(`xfdl 파일이 아니다: ${file.rel}`));
    if (!existsSync(file.abs) || !statSync(file.abs).isFile()) return Promise.resolve(fail(`파일이 없습니다: ${file.rel}`));
    if (statSync(file.abs).size > ctx.settings.files.maxFileBytes) return Promise.resolve(fail(`파일이 너무 큽니다: ${file.rel}`));
    const decoded = decodeText(readFileSync(file.abs));
    if (decoded.binary) return Promise.resolve(fail(`바이너리 파일입니다: ${file.rel}`));
    const result = lintXfdl(decoded.text);
    const errors = result.diagnostics.filter((d) => d.severity === "error").length;
    const head = result.diagnostics.length === 0 ? `${file.rel}: 문제 없음` : `${file.rel}: 오류 ${errors} · 경고 ${result.diagnostics.length - errors}`;
    const output = [head, ...result.diagnostics.map((d) => formatNexacroDiagnostic(file.rel, d)), ...result.notes.map((n) => `(${n})`)].join("\n");
    return Promise.resolve({ ok: true, output });
  },
};
