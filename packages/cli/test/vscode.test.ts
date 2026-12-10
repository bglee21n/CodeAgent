import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANIFEST_FILE, hashTree } from "../src/install.js";
import {
  EXTENSION_ID,
  codeFromDir,
  compareVersions,
  findPackagedVsix,
  installedVersions,
  locateVsCode,
  vscodeCommand,
  type CodeRunResult,
  type VsCodeInstall,
  type VscodeDeps,
} from "../src/vscode.js";

let tmp: string;
let pkg: string;
let code: string;
let ext: string;
beforeEach(() => {
  tmp = mkdtempSync(path.join(tmpdir(), "codeagent-vscode-"));
  pkg = path.join(tmp, "패키지 폴더");
  code = path.join(tmp, "App", "Microsoft VS Code");
  ext = path.join(tmp, "extensions");
  mkdirSync(path.join(pkg, "vscode"), { recursive: true });
  writeFileSync(path.join(pkg, "vscode", "codeagent-vscode-0.2.0.vsix"), "vsix");
  writeFileSync(path.join(pkg, "agent.cmd"), "@echo off\r\n");
  writeManifest();
  mkdirSync(path.join(code, "bin"), { recursive: true });
  mkdirSync(path.join(code, "resources", "app", "out"), { recursive: true });
  writeFileSync(path.join(code, "Code.exe"), "");
  writeFileSync(path.join(code, "bin", "code.cmd"), "");
  writeFileSync(path.join(code, "resources", "app", "out", "cli.js"), "");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

function writeManifest(): void {
  const manifest = { name: "codeagent", version: "0.2.0", commit: "abc", builtAt: "t", components: {}, files: hashTree(pkg) };
  writeFileSync(path.join(pkg, MANIFEST_FILE), JSON.stringify(manifest));
}

function installExtension(version: string): void {
  const dir = path.join(ext, `${EXTENSION_ID}-${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "package.json"), "{}");
}

function harness(overrides: Partial<VscodeDeps> = {}): { deps: VscodeDeps; lines: string[]; calls: { code: VsCodeInstall; args: readonly string[] }[] } {
  const lines: string[] = [];
  const calls: { code: VsCodeInstall; args: readonly string[] }[] = [];
  const deps: VscodeDeps = {
    env: { VSCODE_EXTENSIONS: ext, PATH: path.join(code, "bin") },
    registry: () => [],
    run: (c, args): CodeRunResult => {
      calls.push({ code: c, args });
      installExtension("0.2.0");
      return { status: 0, stdout: "Extension 'codeagent-vscode-0.2.0.vsix' was successfully installed.", stderr: "" };
    },
    root: pkg,
    ...overrides,
  };
  return { deps, lines, calls };
}

const ioOf = (lines: string[]) => ({ out: (l: string) => lines.push(l), err: (l: string) => lines.push(`ERR ${l}`) });

describe("VS Code 확장 설치(vscode install)", () => {
  it("버전 비교: 숫자로, 같으면 정식판이 높다", () => {
    expect(compareVersions("0.1.10", "0.1.9")).toBeGreaterThan(0);
    expect(compareVersions("0.2.0", "0.2.0")).toBe(0);
    expect(compareVersions("0.2.0", "0.2.0-rc.1")).toBeGreaterThan(0);
    expect(compareVersions("1.0.0", "0.9.9")).toBeGreaterThan(0);
  });

  it("패키지의 vsix 를 찾는다(여럿이면 높은 버전)", () => {
    writeFileSync(path.join(pkg, "vscode", "codeagent-vscode-0.1.9.vsix"), "old");
    expect(findPackagedVsix(pkg)).toMatchObject({ rel: "vscode/codeagent-vscode-0.2.0.vsix", version: "0.2.0" });
    expect(findPackagedVsix(tmp)).toBeUndefined();
  });

  it("설치된 버전: 폴더 이름에서, 제거 표시(.obsolete)·package.json 없는 폴더는 뺀다", () => {
    installExtension("0.1.0");
    installExtension("0.1.5");
    mkdirSync(path.join(ext, `${EXTENSION_ID}-0.3.0`));
    writeFileSync(path.join(ext, ".obsolete"), JSON.stringify({ [`${EXTENSION_ID}-0.1.5`]: true }));
    installExtension("0.0.9-win32-x64");
    expect(installedVersions(ext)).toEqual(["0.0.9", "0.1.0"]);
    expect(installedVersions(path.join(tmp, "없음"))).toEqual([]);
  });

  it("VS Code 찾기: --code(설치 폴더·Code.exe·bin·code.cmd), PATH, 레지스트리, 버전 폴더 배치", () => {
    for (const given of [code, path.join(code, "Code.exe"), path.join(code, "bin"), path.join(code, "bin", "code.cmd")]) {
      expect(locateVsCode({ explicit: given, env: {}, registry: () => [] })?.dir).toBe(code);
    }
    expect(locateVsCode({ explicit: tmp, env: {}, registry: () => [code] })).toBeUndefined();
    expect(locateVsCode({ env: { PATH: path.join(code, "bin") }, registry: () => [] })?.dir).toBe(code);
    expect(locateVsCode({ env: {}, registry: () => [path.join(tmp, "없음"), code] })?.dir).toBe(code);
    expect(locateVsCode({ env: {}, registry: () => [] })).toBeUndefined();

    const versioned = path.join(tmp, "versioned");
    mkdirSync(path.join(versioned, "abc123", "resources", "app", "out"), { recursive: true });
    writeFileSync(path.join(versioned, "Code.exe"), "");
    writeFileSync(path.join(versioned, "abc123", "resources", "app", "out", "cli.js"), "");
    expect(codeFromDir(versioned)?.cli).toBe(path.join(versioned, "abc123", "resources", "app", "out", "cli.js"));
  });

  it("확장이 없으면 Code.exe 로 cli.js --install-extension 을 부른다", () => {
    const { deps, lines, calls } = harness();
    expect(vscodeCommand(["install"], ioOf(lines), deps)).toBe(0);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.code.exe).toBe(path.join(code, "Code.exe"));
    expect(calls[0]?.args).toEqual(["--install-extension", path.join(pkg, "vscode", "codeagent-vscode-0.2.0.vsix"), "--force"]);
    expect(lines.join("\n")).toContain("설치된 확장: 없음");
    expect(lines.at(-1)).toContain("설치했습니다");
  });

  it("같은 버전 이상이 있으면 건너뛰고(--force 면 다시), 이전 버전이면 업데이트한다", () => {
    installExtension("0.2.0");
    let h = harness();
    expect(vscodeCommand(["install"], ioOf(h.lines), h.deps)).toBe(0);
    expect(h.calls).toHaveLength(0);
    expect(h.lines.at(-1)).toContain("이미 설치되어 있습니다");

    h = harness();
    expect(vscodeCommand(["install", "--force"], ioOf(h.lines), h.deps)).toBe(0);
    expect(h.calls).toHaveLength(1);

    rmSync(ext, { recursive: true });
    installExtension("0.1.0");
    h = harness();
    expect(vscodeCommand(["install"], ioOf(h.lines), h.deps)).toBe(0);
    expect(h.lines.join("\n")).toContain("업데이트(0.1.0 → 0.2.0)");
  });

  it("--dry-run 은 설치하지 않는다", () => {
    const { deps, lines, calls } = harness();
    expect(vscodeCommand(["install", "--dry-run"], ioOf(lines), deps)).toBe(0);
    expect(calls).toHaveLength(0);
    expect(lines.at(-1)).toBe("--dry-run: 설치할 것입니다.");
  });

  it("실패: 확장 파일 없음·해시 다름·VS Code 없음·설치 명령 실패, 잘못된 사용은 2", () => {
    let h = harness({ root: tmp });
    expect(vscodeCommand(["install"], ioOf(h.lines), h.deps)).toBe(1);

    writeFileSync(path.join(pkg, "vscode", "codeagent-vscode-0.2.0.vsix"), "changed");
    h = harness();
    expect(vscodeCommand(["install"], ioOf(h.lines), h.deps)).toBe(1);
    expect(h.lines.join("\n")).toContain("MANIFEST.json 과 다릅니다");
    writeManifest();

    h = harness({ env: { VSCODE_EXTENSIONS: ext } });
    expect(vscodeCommand(["install"], ioOf(h.lines), h.deps)).toBe(1);
    expect(h.lines.join("\n")).toContain("VS Code 를 찾지 못했습니다");
    expect(h.lines.join("\n")).toContain("VSIX에서 설치");

    h = harness({ run: () => ({ status: 1, stdout: "", stderr: "boom" }) });
    expect(vscodeCommand(["install"], ioOf(h.lines), h.deps)).toBe(1);
    expect(h.lines.join("\n")).toContain("종료 코드 1");

    h = harness({ run: () => ({ status: 0, stdout: "", stderr: "" }) });
    expect(vscodeCommand(["install"], ioOf(h.lines), h.deps)).toBe(1);
    expect(h.lines.join("\n")).toContain("찾지 못했습니다");

    h = harness();
    expect(vscodeCommand([], ioOf(h.lines), h.deps)).toBe(2);
    expect(vscodeCommand(["install", "--code"], ioOf(h.lines), h.deps)).toBe(2);
    expect(vscodeCommand(["--help"], ioOf(h.lines), h.deps)).toBe(0);
  });
});
