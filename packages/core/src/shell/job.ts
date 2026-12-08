import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import path from "node:path";

/**
 * Windows Job Object 도우미(PRD 7.4 실행 제어).
 * 명령을 실행하는 PowerShell 이 자기 자신을 KILL_ON_JOB_CLOSE Job 에 넣는다. 그 뒤 띄운 모든 자손이 같은
 * Job 에 들어가므로, PowerShell 이 끝나거나 강제 종료되면(Job 핸들이 닫히면) 부모가 먼저 끝난 고아 손자까지
 * 운영체제가 함께 끝낸다. 핸들은 상속되지 않게 만든다.
 *
 * C# 을 매번 컴파일하면 느리므로 데이터 폴더에 한 번 컴파일해 두고(소스 해시가 이름) 불러 쓴다.
 */
export const JOB_SOURCE = String.raw`
using System;
using System.Runtime.InteropServices;
namespace CodeAgent {
  public static class Job {
    [StructLayout(LayoutKind.Sequential)]
    struct Basic {
      public long PerProcessUserTimeLimit; public long PerJobUserTimeLimit; public uint LimitFlags;
      public UIntPtr MinimumWorkingSetSize; public UIntPtr MaximumWorkingSetSize; public uint ActiveProcessLimit;
      public UIntPtr Affinity; public uint PriorityClass; public uint SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)]
    struct Io { public ulong R, W, O, RB, WB, OB; }
    [StructLayout(LayoutKind.Sequential)]
    struct Extended {
      public Basic BasicLimits; public Io IoInfo; public UIntPtr ProcessMemoryLimit; public UIntPtr JobMemoryLimit;
      public UIntPtr PeakProcessMemoryUsed; public UIntPtr PeakJobMemoryUsed;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref Extended info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    static IntPtr handle;
    public static bool KillOnClose() {
      handle = CreateJobObject(IntPtr.Zero, null);
      if (handle == IntPtr.Zero) return false;
      Extended info = new Extended();
      info.BasicLimits.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
      if (!SetInformationJobObject(handle, 9, ref info, (uint)Marshal.SizeOf(typeof(Extended)))) return false;
      return AssignProcessToJobObject(handle, GetCurrentProcess());
    }
  }
}
`;

const pending = new Map<string, Promise<string | undefined>>();

/** 데이터 폴더의 도우미 DLL 경로. 없으면 컴파일한다. 실패하면 undefined(Job 없이 실행). */
export function ensureJobHelper(dir: string, executable = "powershell.exe"): Promise<string | undefined> {
  if (process.platform !== "win32") return Promise.resolve(undefined);
  const hash = createHash("sha256").update(JOB_SOURCE).digest("hex").slice(0, 12);
  const dll = path.join(dir, `codeagent-job-${hash}.dll`);
  if (existsSync(dll)) return Promise.resolve(dll);
  let job = pending.get(dll);
  if (job === undefined) {
    job = compile(dll, executable);
    pending.set(dll, job);
    void job.finally(() => pending.delete(dll));
  }
  return job;
}

function compile(dll: string, executable: string): Promise<string | undefined> {
  mkdirSync(path.dirname(dll), { recursive: true });
  const temp = `${dll}.${process.pid}.${Date.now()}.tmp.dll`;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    `$src = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JOB_SOURCE, "utf8").toString("base64")}'))`,
    `Add-Type -TypeDefinition $src -OutputAssembly ${psQuote(temp)} -OutputType Library`,
  ].join("\n");
  return new Promise((resolve) => {
    const ps = spawn(
      executable,
      ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")],
      { stdio: "ignore", windowsHide: true },
    );
    ps.on("error", () => resolve(undefined));
    ps.on("close", (code) => {
      if (code !== 0 || !existsSync(temp)) {
        rmSync(temp, { force: true });
        resolve(undefined);
        return;
      }
      try {
        renameSync(temp, dll);
      } catch {
        // 다른 프로세스가 먼저 만들었다
        rmSync(temp, { force: true });
      }
      resolve(existsSync(dll) ? dll : undefined);
    });
  });
}

/** PowerShell 작은따옴표 문자열 */
export function psQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** 명령 앞에 붙일 Job 진입 줄. 실패해도 명령은 실행한다. */
export function jobPrelude(dll: string | undefined): string {
  if (dll === undefined) return "";
  return `try { Add-Type -Path ${psQuote(dll)}; [void][CodeAgent.Job]::KillOnClose() } catch { }`;
}
