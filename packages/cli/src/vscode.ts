/**
 * 반입 패키지에 든 VS Code 확장(.vsix)을 이 PC 의 VS Code 에 설치한다.
 *
 * - 확장 폴더에 같은 버전 이상의 CodeAgent 확장이 없을 때만 설치한다(이전 버전이면 새 버전으로 바꾼다).
 * - VS Code 는 지정한 위치 → PATH 의 code.cmd → 설치 기록(레지스트리) → 기본 설치 폴더 순으로 찾는다.
 *   사내 PC 는 PATH 에 code 가 없거나 D:\ 같은 다른 드라이브에 설치한 경우가 있다.
 * - code.cmd 가 하는 일(ELECTRON_RUN_AS_NODE=1 로 Code.exe 가 cli.js 를 실행)을 직접 해서 셸을 거치지 않는다.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { CliIo } from "./io.js";
import { MANIFEST_FILE, packageRoot, sha256File, type Manifest } from "./install.js";

/** 패키지 안 확장 폴더 */
export const VSCODE_DIR = "vscode";
/** <publisher>.<name> (packages/vscode/package.json) */
export const EXTENSION_ID = "codeagent.codeagent-vscode";

export const VSCODE_USAGE = [
  "사용법: codeagent vscode install [--force] [--dry-run] [--code <VS Code 폴더|Code.exe|code.cmd>] [--package <패키지 폴더>]",
  "",
  "  반입 패키지의 vscode\\codeagent-vscode-<버전>.vsix 를 VS Code 에 설치한다.",
  "  같은 버전 이상이 이미 있으면 건너뛰고, 이전 버전이면 새 버전으로 바꾼다.",
  "  --force    이미 있어도 다시 설치",
  "  --dry-run  설치하지 않고 찾은 것만 보여 준다",
  "  --code     VS Code 를 자동으로 못 찾을 때 위치를 준다",
].join("\n");

export interface PackagedVsix {
  file: string;
  /** 패키지 루트 기준 경로(/ 구분) — MANIFEST.json 의 키 */
  rel: string;
  version: string;
}

const VSIX_NAME = /^codeagent-vscode-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)\.vsix$/;

/** 패키지의 vscode 폴더에서 확장 파일을 찾는다(여럿이면 가장 높은 버전) */
export function findPackagedVsix(root: string): PackagedVsix | undefined {
  const dir = path.join(root, VSCODE_DIR);
  if (!existsSync(dir)) return undefined;
  const found = readdirSync(dir)
    .map((name) => ({ name, m: VSIX_NAME.exec(name) }))
    .filter((x): x is { name: string; m: RegExpExecArray } => x.m !== null)
    .map(({ name, m }) => ({ file: path.join(dir, name), rel: `${VSCODE_DIR}/${name}`, version: m[1] ?? "" }));
  found.sort((a, b) => compareVersions(b.version, a.version));
  return found[0];
}

/** 1.2.10 > 1.2.9. 앞의 세 숫자만 비교하고, 같으면 정식판이 미리보기판(-…)보다 높다 */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string): number[] => (/^(\d+)\.(\d+)\.(\d+)/.exec(v) ?? []).slice(1).map(Number);
  const [x, y] = [parse(a), parse(b)];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d;
  }
  return (a.includes("-") ? 0 : 1) - (b.includes("-") ? 0 : 1);
}

export interface VsCodeInstall {
  /** 설치 폴더 */
  dir: string;
  exe: string;
  /** resources\app\out\cli.js */
  cli: string;
}

/** 설치 폴더에서 Code.exe 와 cli.js 를 찾는다(버전 폴더 아래에 resources 를 두는 배치도 본다) */
export function codeFromDir(dir: string): VsCodeInstall | undefined {
  const exe = path.join(dir, "Code.exe");
  if (!existsSync(exe)) return undefined;
  const direct = path.join(dir, "resources", "app", "out", "cli.js");
  if (existsSync(direct)) return { dir, exe, cli: direct };
  for (const name of readdirSync(dir)) {
    const cli = path.join(dir, name, "resources", "app", "out", "cli.js");
    if (existsSync(cli)) return { dir, exe, cli };
  }
  return undefined;
}

/** --code 로 받은 경로: 설치 폴더, Code.exe, bin 폴더, bin\code.cmd 모두 받는다 */
function installDirOf(given: string): string {
  let p = path.resolve(given);
  if (existsSync(p) && statSync(p).isFile()) p = path.dirname(p);
  if (path.basename(p).toLowerCase() === "bin") p = path.dirname(p);
  return p;
}

export interface LocateOptions {
  explicit?: string;
  env: NodeJS.ProcessEnv;
  /** 설치 기록(레지스트리)의 InstallLocation 들 */
  registry: () => string[];
}

/** VS Code 를 찾는다. --code 를 줬으면 그 위치만 본다 */
export function locateVsCode(options: LocateOptions): VsCodeInstall | undefined {
  if (options.explicit !== undefined) return codeFromDir(installDirOf(options.explicit));
  const env = options.env;
  const candidates: string[] = [];
  for (const entry of (env.PATH ?? env.Path ?? "").split(path.delimiter)) {
    if (entry !== "" && existsSync(path.join(entry, "code.cmd"))) candidates.push(path.dirname(entry));
  }
  candidates.push(...options.registry());
  for (const base of [env.LOCALAPPDATA === undefined ? undefined : path.join(env.LOCALAPPDATA, "Programs"), env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    if (base !== undefined) candidates.push(path.join(base, "Microsoft VS Code"));
  }
  for (const dir of candidates) {
    const found = codeFromDir(dir);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** 설치 기록에서 VS Code(Insiders 제외) 설치 위치를 읽는다. 한글 경로를 위해 PowerShell 에 UTF-8 로 출력시킨다 */
export function registryInstallLocations(): string[] {
  if (process.platform !== "win32") return [];
  const script = [
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    "$keys = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*','HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\*'",
    "Get-ItemProperty $keys -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Microsoft Visual Studio Code*' -and $_.DisplayName -notlike '*Insiders*' } | ForEach-Object { $_.InstallLocation }",
  ].join("; ");
  const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 30_000, windowsHide: true });
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().replace(/[\\/]+$/, ""))
    .filter((line) => line !== "");
}

/** 확장 폴더: 휴대용(설치 폴더\data) → VSCODE_EXTENSIONS → %USERPROFILE%\.vscode\extensions */
export function extensionsDir(env: NodeJS.ProcessEnv, code?: VsCodeInstall): string {
  if (code !== undefined && existsSync(path.join(code.dir, "data"))) return path.join(code.dir, "data", "extensions");
  if (env.VSCODE_EXTENSIONS !== undefined && env.VSCODE_EXTENSIONS !== "") return env.VSCODE_EXTENSIONS;
  return path.join(env.USERPROFILE ?? homedir(), ".vscode", "extensions");
}

/** 확장 폴더에 있는 이 확장의 버전들. 제거했지만 폴더가 남은 것(.obsolete)은 뺀다 */
export function installedVersions(dir: string, id: string = EXTENSION_ID): string[] {
  if (!existsSync(dir)) return [];
  let obsolete: Record<string, unknown> = {};
  try {
    obsolete = JSON.parse(readFileSync(path.join(dir, ".obsolete"), "utf8")) as Record<string, unknown>;
  } catch {
    // 없으면 빈 목록
  }
  const prefix = `${id.toLowerCase()}-`;
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.toLowerCase().startsWith(prefix) || obsolete[name] === true) continue;
    if (!existsSync(path.join(dir, name, "package.json"))) continue;
    // 0.2.0, 0.2.0-rc.1, 플랫폼별 확장이면 0.2.0-win32-x64(플랫폼은 버전이 아니다)
    const m = /^(\d+\.\d+\.\d+(?:-(?!(?:win32|linux|darwin|alpine|web)\b)[0-9A-Za-z.]+)?)/.exec(name.slice(prefix.length));
    if (m?.[1] !== undefined) out.push(m[1]);
  }
  return out.sort(compareVersions);
}

export interface CodeRunResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
}

/** code.cmd 와 같게: ELECTRON_RUN_AS_NODE=1 로 Code.exe 가 cli.js 를 실행한다 */
export function runCodeCli(code: VsCodeInstall, args: readonly string[]): CodeRunResult {
  const env: NodeJS.ProcessEnv = { ...process.env, ELECTRON_RUN_AS_NODE: "1" };
  delete env.VSCODE_DEV;
  const result = spawnSync(code.exe, [code.cli, ...args], { env, encoding: "utf8", timeout: 300_000, windowsHide: true });
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "", ...(result.error === undefined ? {} : { error: result.error }) };
}

export interface VscodeDeps {
  env: NodeJS.ProcessEnv;
  registry: () => string[];
  run: (code: VsCodeInstall, args: readonly string[]) => CodeRunResult;
  /** 패키지 루트(기본: 실행 중인 번들의 위치) */
  root?: string;
}

const defaultDeps = (): VscodeDeps => ({ env: process.env, registry: registryInstallLocations, run: runCodeCli });

export function vscodeCommand(args: readonly string[], io: CliIo, deps: VscodeDeps = defaultDeps()): number {
  const [sub, ...rest] = args;
  if (sub === "--help" || sub === "-h") {
    io.out(VSCODE_USAGE);
    return 0;
  }
  if (sub !== "install") {
    io.err(VSCODE_USAGE);
    return 2;
  }
  let force = false;
  let dryRun = false;
  let explicit: string | undefined;
  let root = deps.root;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === "--force") force = true;
    else if (a === "--dry-run") dryRun = true;
    else if ((a === "--code" || a === "--package") && rest[i + 1] !== undefined) {
      if (a === "--code") explicit = rest[++i];
      else root = rest[++i];
    } else {
      io.err(VSCODE_USAGE);
      return 2;
    }
  }

  root ??= packageRoot();
  const vsix = root === undefined ? undefined : findPackagedVsix(root);
  if (root === undefined || vsix === undefined) {
    io.err("반입 패키지에 VS Code 확장(vscode\\codeagent-vscode-<버전>.vsix)이 없습니다. 패키지 폴더에서 실행하거나 --package 로 주세요.");
    return 1;
  }
  // 손상된 확장을 설치하지 않는다(MANIFEST.json 이 있으면 해시를 맞춰 본다)
  const manifestFile = path.join(root, MANIFEST_FILE);
  if (existsSync(manifestFile)) {
    const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Manifest;
    const expected = manifest.files[vsix.rel];
    if (expected === undefined || expected !== sha256File(vsix.file)) {
      io.err(`확장 파일이 MANIFEST.json 과 다릅니다: ${vsix.rel}. 패키지를 다시 반입하세요.`);
      return 1;
    }
  }
  io.out(`패키지의 확장: ${path.basename(vsix.file)} (${vsix.version})`);

  const code = locateVsCode({ ...(explicit === undefined ? {} : { explicit }), env: deps.env, registry: deps.registry });
  if (code === undefined) {
    io.err(
      explicit === undefined
        ? "VS Code 를 찾지 못했습니다. VS Code 를 설치한 뒤 다시 하거나, --code <VS Code 설치 폴더> 로 위치를 주세요."
        : `VS Code 를 찾지 못했습니다: ${explicit} (Code.exe 와 resources\\app\\out\\cli.js 가 있는 설치 폴더를 주세요)`,
    );
    io.err(`직접 설치: 확장 보기(Ctrl+Shift+X) → … → VSIX에서 설치 → ${vsix.file}`);
    return 1;
  }
  io.out(`VS Code: ${code.dir}`);
  const extDir = extensionsDir(deps.env, code);
  const before = installedVersions(extDir);
  const newest = before.at(-1);
  io.out(`설치된 확장: ${newest === undefined ? "없음" : newest} (${extDir})`);

  if (!force && newest !== undefined && compareVersions(newest, vsix.version) >= 0) {
    io.out("이미 설치되어 있습니다. 다시 설치하려면 --force 를 붙입니다.");
    return 0;
  }
  const action = newest === undefined ? "설치" : compareVersions(newest, vsix.version) < 0 ? `업데이트(${newest} → ${vsix.version})` : "다시 설치";
  if (dryRun) {
    io.out(`--dry-run: ${action}할 것입니다.`);
    return 0;
  }
  io.out(`${action}합니다…`);
  // 같은 버전을 다시 넣을 때도 덮어쓰도록 --force (설치 여부는 위에서 이미 정했다)
  const result = deps.run(code, ["--install-extension", vsix.file, "--force"]);
  const output = `${result.stdout}${result.stderr}`.trim();
  if (result.error !== undefined || result.status !== 0) {
    if (output !== "") io.err(output);
    io.err(`설치하지 못했습니다${result.error === undefined ? ` (종료 코드 ${String(result.status)})` : `: ${result.error.message}`}.`);
    io.err(`직접 설치: 확장 보기(Ctrl+Shift+X) → … → VSIX에서 설치 → ${vsix.file}`);
    return 1;
  }
  if (output !== "") io.out(output);
  if (!installedVersions(extDir).includes(vsix.version)) {
    io.err(`설치 명령은 끝났지만 확장 폴더에서 ${vsix.version} 을 찾지 못했습니다: ${extDir}`);
    return 1;
  }
  io.out("설치했습니다. 열려 있는 VS Code 창은 다시 불러오세요(명령 팔레트 → Developer: Reload Window).");
  return 0;
}
