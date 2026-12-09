/**
 * codeagent nexacro lint <파일·폴더…> (4단계 M28): 넥사크로 화면(.xfdl)을 결정론적으로 검사한다.
 * 폴더면 그 아래 .xfdl 을 모두. 종료 코드: 0 오류 없음(경고만 있어도 0), 1 오류 있음, 2 잘못된 사용.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { decodeText, formatNexacroDiagnostic, lintXfdl } from "@codeagent/core";
import type { CliIo } from "./io.js";

export const NEXACRO_USAGE = "사용법: codeagent nexacro lint <.xfdl 파일 또는 폴더…>";

const SKIP_DIRS = new Set(["node_modules", ".git", ".svn"]);

function collect(target: string, out: string[]): void {
  const stat = statSync(target);
  if (stat.isFile()) {
    out.push(target);
    return;
  }
  for (const entry of readdirSync(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) collect(full, out);
    } else if (entry.name.toLowerCase().endsWith(".xfdl")) out.push(full);
  }
}

export function nexacroCommand(args: readonly string[], io: CliIo): number {
  const [sub, ...targets] = args;
  if (sub !== "lint" || targets.length === 0) {
    io.err(NEXACRO_USAGE);
    return 2;
  }
  const files: string[] = [];
  for (const t of targets) {
    if (!existsSync(t)) {
      io.err(`없는 경로: ${t}`);
      return 2;
    }
    collect(path.resolve(t), files);
  }
  let errors = 0;
  let warnings = 0;
  for (const file of files) {
    const decoded = decodeText(readFileSync(file));
    const shown = path.relative(process.cwd(), file) || file;
    if (decoded.binary) {
      io.out(`${shown}: 바이너리 파일이라 건너뜀`);
      continue;
    }
    const result = lintXfdl(decoded.text);
    for (const d of result.diagnostics) {
      if (d.severity === "error") errors++;
      else warnings++;
      io.out(formatNexacroDiagnostic(shown.split(path.sep).join("/"), d));
    }
  }
  io.out(`xfdl ${files.length}개 · 오류 ${errors} · 경고 ${warnings}`);
  return errors > 0 ? 1 : 0;
}
