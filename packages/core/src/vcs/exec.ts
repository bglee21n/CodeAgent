import { spawn } from "node:child_process";

export interface ProcessResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

/** 실행 파일을 인자 배열로 부른다(셸을 거치지 않는다) */
export function runProcess(
  exe: string,
  args: readonly string[],
  options: { cwd: string; env: Record<string, string>; input?: string | Buffer; timeoutMs?: number },
): Promise<ProcessResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      timeout: options.timeoutMs ?? 120000,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }));
    child.stdin.end(options.input ?? "");
  });
}

/** PATH 에서 실행 파일을 찾는다(Windows 는 PATHEXT 없이 .exe 만) */
export function findOnPath(name: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean): string | undefined {
  const pathValue = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";
  const sep = process.platform === "win32" ? ";" : ":";
  const file = process.platform === "win32" && !name.toLowerCase().endsWith(".exe") ? `${name}.exe` : name;
  for (const dir of pathValue.split(sep)) {
    const d = dir.trim().replace(/^"|"$/g, "");
    if (d === "") continue;
    const candidate = `${d.replace(/[\\/]+$/, "")}${process.platform === "win32" ? "\\" : "/"}${file}`;
    if (exists(candidate)) return candidate;
  }
  return undefined;
}

/** 주석·끝 쉼표가 있는 JSON(VS Code 설정 파일)을 읽는다 */
export function parseJsonc(text: string): unknown {
  let out = "";
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i] ?? "";
    const next = text[i + 1] ?? "";
    if (inString) {
      out += ch;
      if (ch === "\\") {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i++;
    } else if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
    } else if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
    } else {
      out += ch;
      i++;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

/** XML 문자 참조를 푼다(svn --xml 출력) */
export function xmlDecode(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}

/** 요소의 속성 값 */
export function xmlAttr(tag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}="([^"]*)"`).exec(tag);
  return m?.[1] === undefined ? undefined : xmlDecode(m[1]);
}

/** 첫 번째 <name>…</name> 의 글 */
export function xmlText(xml: string, name: string): string | undefined {
  const m = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(xml);
  return m?.[1] === undefined ? undefined : xmlDecode(m[1]);
}

/** 모든 <name …>…</name> 블록(여는 태그 포함) */
export function xmlBlocks(xml: string, name: string): { open: string; body: string }[] {
  const re = new RegExp(`(<${name}(?:\\s[^>]*)?>)([\\s\\S]*?)</${name}>`, "g");
  return [...xml.matchAll(re)].map((m) => ({ open: m[1] ?? "", body: m[2] ?? "" }));
}
