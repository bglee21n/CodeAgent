#!/usr/bin/env node
/**
 * 사내 반입 패키지를 만든다(1단계 계획 M9). 사내 PC 에는 아무것도 설치하지 않는다.
 *
 *   npm run package            release/codeagent-<버전>-win-x64/ 와 같은 이름의 .zip
 *   npm run package -- --allow-dirty   커밋하지 않은 변경이 있어도(시험용)
 *
 * 순서: 빌드(tsc -b) → vendor 확인 → rolldown 으로 CLI 한 파일 번들 → node.exe·MinGit·평가 과제·문서·
 *       라이선스 복사 → VS Code 확장(.vsix, package-vscode.mjs 로 새로 만든다)·install.cmd →
 *       MANIFEST.json(파일별 SHA-256) → zip(Windows 기본 bsdtar)
 */
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const lock = JSON.parse(readFileSync(path.join(root, "vendor", "vendor.lock.json"), "utf8"));

function run(exe, argv, options = {}) {
  const result = spawnSync(exe, argv, { cwd: root, encoding: "utf8", shell: false, ...options });
  if (result.status !== 0) throw new Error(`${exe} ${argv.join(" ")} 실패\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  return (result.stdout ?? "").trim();
}

function gitText(argv) {
  const git = path.join(root, "vendor", "mingit", "cmd", "git.exe");
  return run(existsSync(git) ? git : "git", argv);
}

/** CRLF 로 쓴다(.cmd 는 LF 이면 cmd.exe 가 줄을 잘못 읽을 수 있다) */
function writeCrlf(file, text) {
  writeFileSync(file, text.replace(/\r?\n/g, "\r\n"));
}

// 1) 소스 상태
const commit = gitText(["rev-parse", "--short", "HEAD"]);
const dirty = gitText(["status", "--porcelain"]) !== "";
if (dirty && !args.has("--allow-dirty")) {
  throw new Error("커밋하지 않은 변경이 있습니다. 커밋한 뒤 만들거나 --allow-dirty 로 시험용 패키지를 만드세요.");
}
const version = JSON.parse(readFileSync(path.join(root, "packages", "core", "package.json"), "utf8")).version;

// 2) 빌드와 vendor 확인
console.log("빌드(tsc -b)…");
run(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-b"]);
console.log("vendor 확인…");
run(process.execPath, [path.join(root, "scripts", "vendor.mjs"), "verify"], { stdio: "inherit" });

const name = `codeagent-${version}-win-x64`;
const releaseDir = path.join(root, "release");
const out = path.join(releaseDir, name);
rmSync(out, { recursive: true, force: true });
rmSync(`${out}.zip`, { force: true });
mkdirSync(path.join(out, "app"), { recursive: true });

// 3) 번들: 코어·CLI·평가와 의존 패키지를 한 파일로
console.log("번들(rolldown)…");
const bundle = await rolldown({
  input: path.join(root, "packages", "cli", "dist", "main.js"),
  platform: "node",
  logLevel: "warn",
});
const { output } = await bundle.write({ file: path.join(out, "app", "codeagent.mjs"), format: "esm", sourcemap: false });
await bundle.close();
const moduleIds = output.flatMap((chunk) => (chunk.type === "chunk" ? chunk.moduleIds : []));
const thirdParty = new Map();
for (const id of moduleIds) {
  // 마지막 node_modules 아래가 실제로 묶인 패키지다(중첩 설치면 루트와 버전이 다를 수 있다)
  const normalized = id.replace(/\\/g, "/");
  const m = normalized.match(/^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\/(?!.*\/node_modules\/)/);
  if (m && !m[2].startsWith("@codeagent/")) thirdParty.set(m[2], m[1]);
}

// 4) 실행 파일·과제·문서
cpSync(path.join(root, "vendor", "node", "node.exe"), path.join(out, "node.exe"));
cpSync(path.join(root, "vendor", "mingit"), path.join(out, "mingit"), { recursive: true });
cpSync(path.join(root, "eval", "tasks"), path.join(out, "eval", "tasks"), { recursive: true });
cpSync(path.join(root, "eval", "settings"), path.join(out, "eval", "settings"), { recursive: true });
// 5단계 M38: 사내에서 qwen 결과를 gemma 기준선과 비교한다(codeagent eval compare)
cpSync(path.join(root, "eval", "baselines"), path.join(out, "eval", "baselines"), { recursive: true });
cpSync(path.join(root, "docs", "package", "README.md"), path.join(out, "README.md"));
cpSync(path.join(root, "docs", "package", "CHECKLIST.md"), path.join(out, "CHECKLIST.md"));
writeCrlf(
  path.join(out, "agent.cmd"),
  [
    "@echo off",
    "rem codeagent - 같은 폴더의 node.exe 로만 실행한다(시스템 Node.js 는 쓰지 않는다).",
    "rem 평가 채점 명령이 node 를 찾을 수 있게 PATH 끝에 이 폴더를 붙인다(시스템 Node.js 가 있으면 그것이 먼저).",
    "setlocal",
    'set "PATH=%PATH%;%~dp0"',
    '"%~dp0node.exe" "%~dp0app\\codeagent.mjs" %*',
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\n"),
);

writeCrlf(
  path.join(out, "install.cmd"),
  [
    "@echo off",
    "rem codeagent 반입 패키지 설치 - 파일 해시를 확인하고, VS Code 확장이 없거나 이전 버전이면 설치한다.",
    "rem 인자는 vscode install 에 넘긴다(--force, --dry-run, --code <VS Code 설치 폴더>).",
    "setlocal",
    'call "%~dp0agent.cmd" verify-install',
    "if errorlevel 1 exit /b %ERRORLEVEL%",
    'call "%~dp0agent.cmd" vscode install %*',
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\n"),
);

// 4-1) VS Code 확장: 같은 커밋으로 VSIX 를 새로 만들어 vscode\ 에 넣는다(install.cmd 가 확장이 없을 때 설치한다)
console.log("VS Code 확장(VSIX)…");
run(process.execPath, [path.join(root, "scripts", "package-vscode.mjs"), ...(args.has("--allow-dirty") ? ["--allow-dirty"] : [])], { stdio: "inherit" });
const vscodePkg = JSON.parse(readFileSync(path.join(root, "packages", "vscode", "package.json"), "utf8"));
const vsixName = `codeagent-vscode-${vscodePkg.version}`;
mkdirSync(path.join(out, "vscode"), { recursive: true });
cpSync(path.join(releaseDir, `${vsixName}.vsix`), path.join(out, "vscode", `${vsixName}.vsix`));
cpSync(path.join(root, "docs", "vscode", "INSTALL.md"), path.join(out, "vscode", "INSTALL.md"));

// 5) 라이선스 고지
const licenseDir = path.join(out, "licenses");
mkdirSync(licenseDir, { recursive: true });
cpSync(path.join(root, "vendor", "node", "LICENSE"), path.join(licenseDir, "node.js-LICENSE.txt"));
cpSync(path.join(root, "vendor", "mingit", "LICENSE.txt"), path.join(licenseDir, "mingit-LICENSE.txt"));
const notices = [
  "codeagent 반입 패키지에 포함된 제3자 소프트웨어",
  "",
  `- Node.js ${lock.node.version} (${lock.node.license}) — licenses/node.js-LICENSE.txt`,
  `- MinGit ${lock.mingit.version} (${lock.mingit.license}) — licenses/mingit-LICENSE.txt, 소스: ${lock.mingit.hashSource}`,
  "",
  "app/codeagent.mjs 에 함께 묶인 npm 패키지:",
  "",
];
for (const [pkgName, dir] of [...thirdParty].sort()) {
  const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const licenseFile = ["LICENSE", "LICENSE.md", "LICENSE.txt", "LICENSE-MIT", "license"].map((f) => path.join(dir, f)).find((f) => existsSync(f));
  if (licenseFile === undefined) throw new Error(`라이선스 파일이 없습니다: ${pkgName}`);
  notices.push(`===== ${pkgName} ${pkg.version} (${pkg.license}) =====`, "", readFileSync(licenseFile, "utf8").trim(), "");
}
writeFileSync(path.join(licenseDir, "THIRD-PARTY-NOTICES.txt"), `${notices.join("\n")}\n`);

// 6) MANIFEST
const { hashTree, MANIFEST_FILE } = await import(pathToFileURL(path.join(root, "packages", "cli", "dist", "install.js")).href);
const manifest = {
  name: "codeagent",
  version,
  commit: dirty ? `${commit}-dirty` : commit,
  builtAt: new Date().toISOString(),
  components: {
    node: lock.node.version,
    mingit: lock.mingit.version,
    "codeagent-vscode": vscodePkg.version,
    ...Object.fromEntries(
      [...thirdParty.keys()].sort().map((n) => [n, JSON.parse(readFileSync(path.join(thirdParty.get(n), "package.json"), "utf8")).version]),
    ),
  },
  files: hashTree(out),
};
writeFileSync(path.join(out, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

// 7) 확인: 번들이 패키지의 node.exe 로 돌고, 해시가 맞는지
const check = (argv) => run(path.join(out, "node.exe"), [path.join(out, "app", "codeagent.mjs"), ...argv], { cwd: out });
console.log(check(["--version"]));
console.log(check(["verify-install"]));
// 확장 파일과 해시: VS Code 가 없는 곳(--code 에 패키지 폴더)을 주면 확장 확인까지만 하고 "찾지 못했습니다"로 끝난다
const vsixCheck = spawnSync(path.join(out, "node.exe"), [path.join(out, "app", "codeagent.mjs"), "vscode", "install", "--dry-run", "--code", out], {
  cwd: out,
  encoding: "utf8",
});
if (!vsixCheck.stdout.includes(`패키지의 확장: ${vsixName}.vsix`)) throw new Error(`패키지의 VS Code 확장 확인 실패\n${vsixCheck.stdout}${vsixCheck.stderr}`);
console.log(vsixCheck.stdout.split("\n")[0]);
const listed = check(["eval", "--list"]).split("\n").length;
console.log(`평가 과제 ${listed}개`);

// 8) zip
const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
run(tar, ["-a", "-cf", `${out}.zip`, "-C", releaseDir, name]);
console.log(`완료: ${out}.zip`);
