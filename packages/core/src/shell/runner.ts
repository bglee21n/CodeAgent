import { spawn } from "node:child_process";
import iconv from "iconv-lite";
import { jobPrelude } from "./job.js";

/**
 * 셸 명령 실행 제어(PRD 7.4): 환경변수 허용 목록, 작업 폴더 고정, 타임아웃, 출력 상한(앞뒤만 남김),
 * 중지·타임아웃 시 프로세스 트리 전체 종료.
 */

export interface RunOptions {
  command: string;
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  /** 남길 출력의 최대 바이트(앞 절반 + 뒤 절반) */
  maxOutputBytes: number;
  executable: string;
  /** Job Object 도우미 DLL(job.ts). 있으면 끝날 때 고아 손자까지 운영체제가 끝낸다 */
  jobHelper?: string;
  signal?: AbortSignal;
  /** 실시간 출력(화면용). 자르기 전의 글 */
  onOutput?: (text: string) => void;
}

export interface RunResult {
  exitCode: number | null;
  /** stdout·stderr 를 도착 순서대로 합친 글(CRLF → LF) */
  output: string;
  /** 잘려 나간 바이트 수 */
  droppedBytes: number;
  timedOut: boolean;
  aborted: boolean;
  durationMs: number;
}

/** 출력 인코딩을 UTF-8 로 맞추고, 네이티브 명령의 종료 코드를 그대로 돌려주는 감싸개 */
export function wrapCommand(command: string, jobHelper?: string): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    jobPrelude(jobHelper),
    "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
    "$OutputEncoding = [System.Text.Encoding]::UTF8",
    "$global:LASTEXITCODE = 0",
    command,
    "$__codeagentOk = $?",
    "if ($global:LASTEXITCODE -ne 0) { exit $global:LASTEXITCODE }",
    "if (-not $__codeagentOk) { exit 1 }",
    "exit 0",
  ].join("\n");
}

/** 허용 목록(대소문자 무시)에 있는 변수만 넘기고 set 을 덧씌운다. */
export function childEnv(
  source: NodeJS.ProcessEnv,
  allow: readonly string[],
  set: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const allowed = new Set(allow.map((n) => n.toLowerCase()));
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && allowed.has(key.toLowerCase())) env[key] = value;
  }
  return { ...env, ...set };
}

/** 앞 절반과 뒤 절반만 남기는 출력 버퍼 */
export class OutputBuffer {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  dropped = 0;

  constructor(private readonly maxBytes: number) {}

  push(chunk: Buffer): void {
    const headCap = Math.floor(this.maxBytes / 2);
    if (this.headBytes < headCap) {
      const take = Math.min(headCap - this.headBytes, chunk.length);
      this.head.push(chunk.subarray(0, take));
      this.headBytes += take;
      chunk = chunk.subarray(take);
    }
    if (chunk.length === 0) return;
    this.tail.push(chunk);
    this.tailBytes += chunk.length;
    const tailCap = this.maxBytes - headCap;
    while (this.tailBytes > tailCap) {
      const first = this.tail[0];
      if (first === undefined) break;
      const excess = this.tailBytes - tailCap;
      if (first.length <= excess) {
        this.tail.shift();
        this.tailBytes -= first.length;
        this.dropped += first.length;
      } else {
        this.tail[0] = first.subarray(excess);
        this.tailBytes -= excess;
        this.dropped += excess;
      }
    }
  }

  text(): string {
    if (this.dropped === 0) return decodeOutput(Buffer.concat([...this.head, ...this.tail]));
    const head = decodeOutput(trimIncompleteEnd(Buffer.concat(this.head)));
    const tail = decodeOutput(skipContinuation(Buffer.concat(this.tail)));
    return `${head}\n… (출력 ${this.dropped.toLocaleString("en-US")}바이트 생략) …\n${tail}`;
  }
}

/** 잘린 머리의 끝에 남은 미완성 UTF-8 글자를 버린다 */
function trimIncompleteEnd(buf: Buffer): Buffer {
  for (let i = 1; i <= 3 && i <= buf.length; i++) {
    const b = buf[buf.length - i] ?? 0;
    if ((b & 0xc0) === 0x80) continue;
    if ((b & 0x80) === 0) return buf;
    const need = b >= 0xf0 ? 4 : b >= 0xe0 ? 3 : 2;
    return i < need ? buf.subarray(0, buf.length - i) : buf;
  }
  return buf;
}

/** 잘린 꼬리의 앞에 남은 UTF-8 연속 바이트를 건너뛴다 */
function skipContinuation(buf: Buffer): Buffer {
  let i = 0;
  while (i < 3 && i < buf.length && ((buf[i] ?? 0) & 0xc0) === 0x80) i++;
  return buf.subarray(i);
}

const utf8 = new TextDecoder("utf-8", { fatal: true });

/** UTF-8 로 읽고, 아니면 CP949 로 읽는다. CRLF 는 LF 로. */
export function decodeOutput(buf: Buffer): string {
  let text: string;
  try {
    text = utf8.decode(buf);
  } catch {
    text = iconv.decode(buf, "cp949");
  }
  return text.replace(/\r\n/g, "\n");
}

const CLIXML_ESCAPE = /_x([0-9A-Fa-f]{4})_/g;
const XML_ENTITY: Record<string, string> = { "&lt;": "<", "&gt;": ">", "&amp;": "&", "&quot;": '"', "&apos;": "'" };

/**
 * Windows PowerShell 은 -EncodedCommand 로 띄우면 오류·경고·진행 스트림을 CLIXML 로 stderr 에 쓴다
 * (`#< CLIXML` 다음 `<Objs><S S="Error">…_x000D__x000A_</S>…`). 모델이 읽을 수 있게 글로 푼다 —
 * 오류·경고 문자열만 남기고 진행 표시는 버린다. 출력이 잘려 닫는 태그가 없어도 푼다.
 */
export function decodeClixml(text: string): string {
  if (!text.includes("#< CLIXML")) return text;
  const unescape = (s: string): string =>
    s.replace(/&(lt|gt|amp|quot|apos);/g, (m) => XML_ENTITY[m] ?? m).replace(CLIXML_ESCAPE, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const out = text
    .replace(/^#< CLIXML\n?/gm, "")
    .replace(/<Objs\b[^>]*>([\s\S]*?)(?:<\/Objs>|$)/g, (_m, inner: string) => {
      const parts: string[] = [];
      for (const s of inner.matchAll(/<S S="(\w+)">([\s\S]*?)(?:<\/S>|$)/g)) {
        const kind = s[1] ?? "";
        const body = unescape(s[2] ?? "");
        parts.push(kind === "Error" || kind === "" ? body : `${kind.toUpperCase()}: ${body}`);
      }
      const joined = parts.join("");
      return joined === "" ? "" : joined.endsWith("\n") ? joined : `${joined}\n`;
    });
  return out.replace(/\r\n/g, "\n");
}

export async function runCommand(options: RunOptions): Promise<RunResult> {
  const started = Date.now();
  const output = new OutputBuffer(options.maxOutputBytes);
  const encoded = Buffer.from(wrapCommand(options.command, options.jobHelper), "utf16le").toString("base64");
  const child = spawn(options.executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let timedOut = false;
  let aborted = false;
  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= child.pid === undefined ? Promise.resolve() : killTree(child.pid);
    return stopping;
  };

  const onData = (chunk: Buffer): void => {
    output.push(chunk);
    options.onOutput?.(decodeOutput(chunk));
  };
  child.stdout.on("data", onData);
  child.stderr.on("data", onData);

  return new Promise<RunResult>((resolve, reject) => {
    let settled = false;
    const timers: NodeJS.Timeout[] = [];
    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      options.signal?.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        output: decodeClixml(output.text()),
        droppedBytes: output.dropped,
        timedOut,
        aborted,
        durationMs: Date.now() - started,
      });
    };
    /** 트리를 끝낸 뒤에도 파이프가 안 닫히면(고아 손자) 스트림을 끊고 끝낸다 */
    const forceClose = (exitCode: number | null): void => {
      void stop().finally(() => {
        timers.push(
          setTimeout(() => {
            child.stdout.destroy();
            child.stderr.destroy();
            finish(exitCode);
          }, 2000),
        );
      });
    };
    const onAbort = (): void => {
      aborted = true;
      forceClose(null);
    };

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      reject(error);
    });
    child.on("exit", (code) => {
      // 루트가 끝났는데 손자가 출력 파이프를 쥐고 있으면 close 가 오지 않는다.
      timers.push(setTimeout(() => forceClose(code), 3000));
    });
    child.on("close", (code) => finish(timedOut || aborted ? null : code));

    timers.push(
      setTimeout(() => {
        timedOut = true;
        forceClose(null);
      }, options.timeoutMs),
    );
    if (options.signal?.aborted === true) onAbort();
    else options.signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/**
 * 프로세스 트리 전체를 끝낸다. 부모가 먼저 끝난 고아 손자도 잡도록 Win32_Process 의 부모 번호로
 * 자손을 먼저 모은 뒤 taskkill /T /F 로 끝내고, 남은 자손을 하나씩 끝낸다.
 */
export async function killTree(pid: number): Promise<void> {
  if (process.platform !== "win32") {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // 이미 끝났다
    }
    return;
  }
  const descendants = await listDescendants(pid);
  await new Promise<void>((resolve) => {
    const k = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    k.on("error", () => resolve());
    k.on("close", () => resolve());
  });
  for (const d of descendants) {
    try {
      process.kill(d);
    } catch {
      // 이미 끝났다
    }
  }
}

/** pid 의 자손 프로세스 번호(부모가 이미 끝났어도 기록된 부모 번호로 찾는다) */
export async function listDescendants(pid: number): Promise<number[]> {
  const script =
    "Get-CimInstance Win32_Process | ForEach-Object { [Console]::Out.WriteLine(\"$($_.ProcessId) $($_.ParentProcessId)\") }";
  const text = await new Promise<string>((resolve) => {
    const out: Buffer[] = [];
    const ps = spawn(
      "powershell.exe",
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    ps.stdout.on("data", (b: Buffer) => out.push(b));
    ps.on("error", () => resolve(""));
    ps.on("close", () => resolve(Buffer.concat(out).toString("ascii")));
  });
  const children = new Map<number, number[]>();
  for (const line of text.split(/\r?\n/)) {
    const [child, parent] = line.trim().split(/\s+/).map(Number);
    if (child === undefined || parent === undefined || Number.isNaN(child) || Number.isNaN(parent) || child === parent) continue;
    const list = children.get(parent) ?? [];
    list.push(child);
    children.set(parent, list);
  }
  const result: number[] = [];
  const queue = [pid];
  const seen = new Set<number>([pid]);
  while (queue.length > 0) {
    const current = queue.shift() ?? pid;
    for (const c of children.get(current) ?? []) {
      if (seen.has(c)) continue;
      seen.add(c);
      result.push(c);
      queue.push(c);
    }
  }
  return result;
}
