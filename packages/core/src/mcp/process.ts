/**
 * MCP 서버 프로세스(4단계 M26). 사용자 설정에 등록한 서버만 띄운다.
 *
 * - PowerShell 감싸개가 자기를 KILL_ON_JOB_CLOSE Job 에 넣은 뒤(shell/job.ts) 서버 실행 파일을 셸 없이 직접 띄운다
 *   (.NET ProcessStartInfo, 인자는 등록 도구 command 와 같은 따옴표 규칙). 서버는 감싸개의 표준 입출력을 그대로 물려받는다.
 *   그래서 코어가 감싸개를 끝내거나 코어가 죽어 Job 핸들이 닫히면 서버와 그 자손도 함께 끝난다.
 * - 작업 폴더는 프로젝트가 아니라 사용자 데이터 폴더다. 프로젝트 폴더에서 npx·python -m 같은 명령을 띄우면 저장소의
 *   로컬 패키지를 불러 저장소 코드가 승인 없이 돈다. 프로젝트 경로가 필요하면 인자 틀의 {projectRoot} 로 넘긴다.
 * - 환경변수는 셸 허용 목록 + 서버의 env + secretEnv(보관소에서 읽은 값)만.
 * - stderr 는 끝부분만 남겨 시작 실패를 알릴 때 쓴다.
 */
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { McpServer, Settings } from "../config/schema.js";
import { ensureJobHelper, jobPrelude, psQuote } from "../shell/job.js";
import { childEnv, killTree } from "../shell/runner.js";
import { quoteWindowsArg } from "../tools/command-tool.js";
import type { McpTransport } from "./client.js";

const STDERR_KEEP = 4000;

/** 서버를 띄우는 PowerShell 글 */
export function serverScript(server: Pick<McpServer, "command">, args: readonly string[], cwd: string, jobHelper?: string): string {
  return [
    "$ProgressPreference = 'SilentlyContinue'",
    jobPrelude(jobHelper),
    "$ErrorActionPreference = 'Stop'",
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    `$psi.FileName = ${psQuote(server.command)}`,
    `$psi.Arguments = ${psQuote(args.map(quoteWindowsArg).join(" "))}`,
    `$psi.WorkingDirectory = ${psQuote(cwd)}`,
    "$psi.UseShellExecute = $false",
    "$p = [System.Diagnostics.Process]::Start($psi)",
    "$p.WaitForExit()",
    "exit $p.ExitCode",
  ].join("\n");
}

export function serverArgs(server: Pick<McpServer, "args">, projectRoot: string): string[] {
  return server.args.map((a) => a.replaceAll("{projectRoot}", projectRoot));
}

export interface SpawnServerOptions {
  server: McpServer;
  settings: Settings;
  projectRoot: string;
  /** 서버 작업 폴더(사용자 데이터 폴더 아래) */
  cwd: string;
  /** secretEnv 의 값(이름 → 값). 없는 값은 넘기지 않는다 */
  secrets: ReadonlyMap<string, string>;
  /** Job Object 도우미가 있는 폴더 */
  binDir: string;
}

export class ProcessTransport implements McpTransport {
  private lineListeners: ((line: string) => void)[] = [];
  private closeListeners: ((reason: string) => void)[] = [];
  private buffer = "";
  private stderrTail = "";
  private ended: string | undefined;

  private constructor(private readonly child: ReturnType<typeof spawn>) {
    const decoder = new TextDecoder("utf-8");
    child.stdout?.on("data", (chunk: Buffer) => {
      this.buffer += decoder.decode(chunk, { stream: true });
      let nl = this.buffer.indexOf("\n");
      while (nl >= 0) {
        const line = this.buffer.slice(0, nl).replace(/\r$/, "");
        this.buffer = this.buffer.slice(nl + 1);
        for (const l of this.lineListeners) l(line);
        nl = this.buffer.indexOf("\n");
      }
    });
    const errDecoder = new TextDecoder("utf-8");
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderrTail = (this.stderrTail + errDecoder.decode(chunk, { stream: true })).slice(-STDERR_KEEP);
    });
    child.stdin?.on("error", () => undefined); // 서버가 먼저 끝나 파이프가 닫힌 경우
    child.on("error", (error) => this.end(`실행하지 못했습니다: ${error.message}`));
    child.on("exit", (code) => this.end(`종료 코드 ${String(code)}`));
  }

  static async spawn(options: SpawnServerOptions): Promise<ProcessTransport> {
    const { server, settings } = options;
    mkdirSync(options.cwd, { recursive: true });
    const jobHelper = await ensureJobHelper(options.binDir, settings.shell.executable);
    const secretEnv: Record<string, string> = {};
    for (const [env, name] of Object.entries(server.secretEnv)) {
      const value = options.secrets.get(name);
      if (value !== undefined) secretEnv[env] = value;
    }
    const script = serverScript(server, serverArgs(server, options.projectRoot), options.cwd, jobHelper);
    const child = spawn(
      settings.shell.executable,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      {
        cwd: options.cwd,
        env: { ...childEnv(process.env, settings.shell.envAllow, settings.shell.envSet), ...server.env, ...secretEnv },
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      },
    );
    return new ProcessTransport(child);
  }

  /** 서버의 stderr 끝부분(PowerShell 진행 기록 머리는 뺀다) */
  get stderr(): string {
    return this.stderrTail.replace(/#< CLIXML\r?\n?/g, "").replace(/<Objs [\s\S]*?<\/Objs>/g, "").trim();
  }

  private end(reason: string): void {
    if (this.ended !== undefined) return;
    this.ended = reason;
    for (const l of this.closeListeners) l(reason);
  }

  send(line: string): void {
    if (this.ended !== undefined) return;
    this.child.stdin?.write(`${line}\n`);
  }

  onLine(listener: (line: string) => void): void {
    this.lineListeners.push(listener);
  }

  onClose(listener: (reason: string) => void): void {
    if (this.ended !== undefined) listener(this.ended);
    else this.closeListeners.push(listener);
  }

  /** 입력을 닫아 끝내기를 알리고(MCP stdio 의 종료 방법), 2초 안에 안 끝나면 트리째 끝낸다 */
  async close(): Promise<void> {
    if (this.ended === undefined) {
      this.child.stdin?.end();
      const exited = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 2000);
        this.child.once("exit", () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
      if (!exited && this.child.pid !== undefined) await killTree(this.child.pid);
    }
    this.end("닫음");
  }
}

/** 서버 작업 폴더: <데이터 폴더>\mcp\<id> */
export function serverWorkDir(dataDir: string, id: string): string {
  return path.join(dataDir, "mcp", id);
}
