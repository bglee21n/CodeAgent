/**
 * 모델 토큰 보관(2단계 계획 M15). `codeagent login` 이 받은 토큰을 사용자 데이터 폴더에 둔다.
 *
 * - Windows: DPAPI(현재 사용자 범위)로 암호화한다. 같은 Windows 계정으로 로그인해야 풀린다 — 파일을 복사해 가도
 *   다른 사람·다른 PC 에서는 읽을 수 없다. 네이티브 모듈 없이 Windows PowerShell 5.1(항상 있다)의
 *   ProtectedData 를 부르고, 토큰은 명령줄이 아니라 표준 입력으로 넘긴다(프로세스 목록에 보이지 않게).
 * - 그 밖의 OS: 암호화하지 않고 파일 권한(0600)으로만 막는다. 클라이언트 대상 OS 는 Windows 다.
 *
 * 3단계 VS Code 확장은 SecretStorage 로 바꿔 끼운다(같은 SecretReader 모양).
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { AgentDirs } from "../paths.js";

export const SECRET_NAME = /^[a-z0-9][a-z0-9._-]*$/;
const EXTENSION = ".secret";

/** 토큰을 이름으로 꺼낸다. 없으면 undefined */
export type SecretReader = (name: string) => string | undefined;

export interface SecretCodec {
  readonly kind: "dpapi" | "plain";
  protect(plain: Buffer): Buffer;
  unprotect(blob: Buffer): Buffer;
}

export class SecretError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SecretError";
  }
}

function powershellPath(env: Readonly<Record<string, string | undefined>>): string {
  // PATH 의 다른 powershell 을 집지 않도록 시스템 폴더의 Windows PowerShell 5.1 을 쓴다
  const root = env["SystemRoot"] ?? env["SYSTEMROOT"] ?? "C:\\Windows";
  return path.win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

function dpapiScript(method: "Protect" | "Unprotect"): string {
  return [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$in = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())",
    "$entropy = [Text.Encoding]::UTF8.GetBytes('CodeAgent.secret.v1')",
    `$out = [System.Security.Cryptography.ProtectedData]::${method}($in, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)`,
    "[Console]::Out.Write([Convert]::ToBase64String($out))",
  ].join("; ");
}

export function dpapiCodec(env: Readonly<Record<string, string | undefined>> = process.env): SecretCodec {
  const run = (method: "Protect" | "Unprotect", input: Buffer): Buffer => {
    let output: string;
    try {
      output = execFileSync(
        powershellPath(env),
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", dpapiScript(method)],
        { input: input.toString("base64"), encoding: "utf8", windowsHide: true, timeout: 30_000, stdio: ["pipe", "pipe", "pipe"] },
      );
    } catch (error) {
      // 오류 메시지에 입력이 섞이지 않도록 원인만 남긴다
      const stderr = (error as { stderr?: unknown }).stderr;
      const detail = typeof stderr === "string" && stderr.trim() !== "" ? `: ${stderr.trim().split(/\r?\n/)[0]}` : "";
      throw new SecretError(`DPAPI ${method === "Protect" ? "암호화" : "복호화"}에 실패했습니다${detail}`);
    }
    return Buffer.from(output.trim(), "base64");
  };
  return { kind: "dpapi", protect: (plain) => run("Protect", plain), unprotect: (blob) => run("Unprotect", blob) };
}

export const plainCodec: SecretCodec = { kind: "plain", protect: (plain) => plain, unprotect: (blob) => blob };

export function defaultCodec(platform: NodeJS.Platform = process.platform): SecretCodec {
  return platform === "win32" ? dpapiCodec() : plainCodec;
}

export function secretsDir(dirs: AgentDirs): string {
  return path.join(dirs.dataDir, "secrets");
}

interface SecretFile {
  version: 1;
  codec: SecretCodec["kind"];
  data: string;
}

export class SecretStore {
  constructor(
    readonly dir: string,
    private readonly codec: SecretCodec = defaultCodec(),
  ) {}

  private file(name: string): string {
    if (!SECRET_NAME.test(name)) throw new SecretError(`토큰 이름이 올바르지 않습니다: ${name}`);
    return path.join(this.dir, `${name}${EXTENSION}`);
  }

  has(name: string): boolean {
    return existsSync(this.file(name));
  }

  get(name: string): string | undefined {
    const file = this.file(name);
    if (!existsSync(file)) return undefined;
    let parsed: SecretFile;
    try {
      parsed = JSON.parse(readFileSync(file, "utf8")) as SecretFile;
    } catch (error) {
      throw new SecretError(`토큰 파일을 읽을 수 없습니다: ${file}`, { cause: error });
    }
    if (parsed.codec !== this.codec.kind) {
      throw new SecretError(`토큰이 다른 방식(${parsed.codec})으로 저장돼 있습니다. codeagent login 으로 다시 저장하세요`);
    }
    return this.codec.unprotect(Buffer.from(parsed.data, "base64")).toString("utf8");
  }

  set(name: string, value: string): void {
    if (value === "") throw new SecretError("빈 토큰은 저장하지 않습니다");
    const file = this.file(name);
    const blob = this.codec.protect(Buffer.from(value, "utf8"));
    mkdirSync(this.dir, { recursive: true });
    const content: SecretFile = { version: 1, codec: this.codec.kind, data: blob.toString("base64") };
    writeFileSync(file, `${JSON.stringify(content)}\n`, { encoding: "utf8", mode: 0o600 });
    if (process.platform !== "win32") chmodSync(file, 0o600);
  }

  remove(name: string): boolean {
    const file = this.file(name);
    if (!existsSync(file)) return false;
    rmSync(file);
    return true;
  }

  list(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(EXTENSION))
      .map((f) => f.slice(0, -EXTENSION.length))
      .filter((n) => SECRET_NAME.test(n))
      .sort();
  }

  reader(): SecretReader {
    return (name) => this.get(name);
  }
}
