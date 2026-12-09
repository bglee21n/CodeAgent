/**
 * LSP 응답 모양(4단계 M27) — vscode 모듈 없이 시험할 수 있는 부분.
 * 줄·열은 VS Code 0부터 → 규약 1부터, 심각도 숫자 → 이름, 진단 코드 → 글.
 */
export type SeverityName = "error" | "warning" | "info" | "hint";

/** vscode.DiagnosticSeverity: Error 0, Warning 1, Information 2, Hint 3 */
export function severityName(severity: number): SeverityName {
  return severity === 0 ? "error" : severity === 1 ? "warning" : severity === 2 ? "info" : "hint";
}

/** Diagnostic.code: string | number | { value, target } */
export function codeText(code: unknown): string | undefined {
  if (typeof code === "string" || typeof code === "number") return String(code);
  if (typeof code === "object" && code !== null && "value" in code) {
    const value = (code as { value: unknown }).value;
    if (typeof value === "string" || typeof value === "number") return String(value);
  }
  return undefined;
}

/**
 * 디스크 내용과 편집기 문서가 같은가(편집 뒤 문서가 다시 읽혔는지). UTF-8 로 읽을 수 없으면 undefined(모른다).
 * 줄 끝·BOM 차이는 보지 않는다.
 */
export function sameAsDisk(disk: Uint8Array, docText: string): boolean | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(disk);
  } catch {
    return undefined;
  }
  const norm = (s: string): string => stripBom(s).replace(/\r\n/g, "\n");
  return norm(text) === norm(docText);
}

function stripBom(s: string): string {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

/** 미리 보기 한 줄(0부터 줄 번호). 읽을 수 없으면 undefined */
export function lineOf(disk: Uint8Array, line: number): string | undefined {
  const text = new TextDecoder("utf-8").decode(disk);
  const lines = stripBom(text).split(/\r?\n/);
  const found = lines[line];
  return found === undefined ? undefined : found.trim().slice(0, 200);
}
