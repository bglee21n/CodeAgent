#!/usr/bin/env node
/**
 * VS Code 확장 번들·VSIX 만들기(3단계 계획 M18). 런타임에 아무것도 내려받지 않도록 모든 것을 VSIX 하나에 넣는다.
 *
 *   npm run build:vscode                    packages/vscode/out/ 만 만든다(개발·확장 시험용)
 *   npm run package:vscode                  release/codeagent-vscode-<버전>.vsix
 *   npm run package:vscode -- --allow-dirty 커밋하지 않은 변경이 있어도(시험용)
 *
 * 순서: tsc -b → rolldown 으로 ① 확장 본체(out/extension.cjs, vscode 는 외부) ② 코어 서버(out/server.mjs)
 *       ③ 웹뷰 스크립트(out/webview/*.js) → (VSIX) 스테이징에 package.json·out·media·MinGit·라이선스 →
 *       extension.vsixmanifest·[Content_Types].xml → zip(Windows 기본 bsdtar) → 파일별 SHA-256(MANIFEST.json)
 * VSIX 는 @vscode/vsce 없이 만든다(반입할 의존성을 늘리지 않는다). 형식은 OPC zip — vsce 가 만드는 것과 같은 두 파일을 쓴다.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rolldown } from "rolldown";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = new Set(process.argv.slice(2));
const outOnly = args.has("--out-only");
const ext = path.join(root, "packages", "vscode");
const outDir = path.join(ext, "out");

function run(exe, argv, options = {}) {
  const result = spawnSync(exe, argv, { cwd: root, encoding: "utf8", shell: false, ...options });
  if (result.status !== 0) throw new Error(`${exe} ${argv.join(" ")} 실패\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  return (result.stdout ?? "").trim();
}

function gitText(argv) {
  const git = path.join(root, "vendor", "mingit", "cmd", "git.exe");
  return run(existsSync(git) ? git : "git", argv);
}

// 1) 소스 상태(VSIX 만)
let commit = "";
if (!outOnly) {
  commit = gitText(["rev-parse", "--short", "HEAD"]);
  const dirty = gitText(["status", "--porcelain"]) !== "";
  if (dirty && !args.has("--allow-dirty")) throw new Error("커밋하지 않은 변경이 있습니다. 커밋한 뒤 만들거나 --allow-dirty 로 시험용 VSIX 를 만드세요.");
}

// 2) 빌드와 번들
console.log("빌드(tsc -b)…");
run(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-b"]);
const webviewConfig = path.join(ext, "tsconfig.webview.json");
if (existsSync(webviewConfig)) run(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-p", webviewConfig]);
rmSync(outDir, { recursive: true, force: true });

const thirdParty = new Map();
async function bundle(input, file, format, external = []) {
  const b = await rolldown({ input, platform: format === "iife" ? "browser" : "node", external, logLevel: "warn" });
  const { output } = await b.write({ file, format, sourcemap: false });
  await b.close();
  for (const id of output.flatMap((chunk) => (chunk.type === "chunk" ? chunk.moduleIds : []))) {
    const normalized = id.replace(/\\/g, "/");
    const m = normalized.match(/^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\/(?!.*\/node_modules\/)/);
    if (m && !m[2].startsWith("@codeagent/")) thirdParty.set(m[2], m[1]);
  }
}
console.log("번들(rolldown)…");
await bundle(path.join(ext, "dist", "extension.js"), path.join(outDir, "extension.cjs"), "cjs", ["vscode"]);
await bundle(path.join(root, "packages", "server", "dist", "main.js"), path.join(outDir, "server.mjs"), "esm");
const webviewDist = path.join(ext, "dist-webview", "webview");
if (existsSync(webviewDist)) {
  for (const file of readdirSync(webviewDist).filter((f) => f.endsWith(".js"))) {
    await bundle(path.join(webviewDist, file), path.join(outDir, "webview", file), "iife");
  }
}
console.log(`out/ 완료: ${outDir}`);
if (outOnly) process.exit(0);

// 3) 스테이징
const pkg = JSON.parse(readFileSync(path.join(ext, "package.json"), "utf8"));
const name = `codeagent-vscode-${pkg.version}`;
const releaseDir = path.join(root, "release");
const stage = path.join(releaseDir, `${name}-stage`);
const vsix = path.join(releaseDir, `${name}.vsix`);
rmSync(stage, { recursive: true, force: true });
rmSync(vsix, { force: true });
const extDir = path.join(stage, "extension");
mkdirSync(extDir, { recursive: true });

// package.json: 실행에 필요 없는 항목을 빼고, 빌드 정보를 넣는다
const shipped = { ...pkg };
delete shipped.dependencies;
delete shipped.devDependencies;
delete shipped.scripts;
delete shipped.type;
shipped.codeagentBuild = { commit, builtAt: new Date().toISOString() };
writeFileSync(path.join(extDir, "package.json"), `${JSON.stringify(shipped, null, 2)}\n`);
cpSync(outDir, path.join(extDir, "out"), { recursive: true });
cpSync(path.join(ext, "media"), path.join(extDir, "media"), { recursive: true });
cpSync(path.join(root, "vendor", "mingit"), path.join(extDir, "mingit"), { recursive: true });
cpSync(path.join(root, "docs", "vscode", "README.md"), path.join(extDir, "readme.md"));

// 4) 라이선스 고지
const lock = JSON.parse(readFileSync(path.join(root, "vendor", "vendor.lock.json"), "utf8"));
const notices = [
  "CodeAgent VS Code 확장에 포함된 제3자 소프트웨어",
  "",
  `- MinGit ${lock.mingit.version} (${lock.mingit.license}) — mingit/LICENSE.txt, 소스: ${lock.mingit.hashSource}`,
  "",
  "out/*.cjs·out/*.mjs 에 함께 묶인 npm 패키지:",
  "",
];
for (const [pkgName, dir] of [...thirdParty].sort()) {
  const p = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
  const licenseFile = ["LICENSE", "LICENSE.md", "LICENSE.txt", "License.txt", "LICENSE-MIT", "license"].map((f) => path.join(dir, f)).find((f) => existsSync(f));
  if (licenseFile === undefined) throw new Error(`라이선스 파일이 없습니다: ${pkgName}`);
  notices.push(`===== ${pkgName} ${p.version} (${p.license}) =====`, "", readFileSync(licenseFile, "utf8").trim(), "");
}
writeFileSync(path.join(extDir, "THIRD-PARTY-NOTICES.txt"), `${notices.join("\n")}\n`);

// 5) VSIX 메타데이터
const xml = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
writeFileSync(
  path.join(stage, "extension.vsixmanifest"),
  `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(pkg.name)}" Version="${xml(pkg.version)}" Publisher="${xml(pkg.publisher)}" />
    <DisplayName>${xml(pkg.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(pkg.description)}</Description>
    <Tags></Tags>
    <Categories>${xml(pkg.categories.join(","))}</Categories>
    <GalleryFlags>Public</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(pkg.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${xml(pkg.extensionKind.join(","))}" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
    </Properties>
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/readme.md" Addressable="true" />
  </Assets>
</PackageManifest>
`,
);
const files = [];
(function walk(dir) {
  for (const entry of readdirSync(dir)) {
    const abs = path.join(dir, entry);
    if (statSync(abs).isDirectory()) walk(abs);
    else files.push(abs);
  }
})(stage);
const types = new Map([[".vsixmanifest", "text/xml"], [".json", "application/json"], [".md", "text/markdown"], [".txt", "text/plain"]]);
for (const f of files) {
  const e = path.extname(f).toLowerCase();
  if (e !== "" && !types.has(e)) types.set(e, "application/octet-stream");
}
writeFileSync(
  path.join(stage, "[Content_Types].xml"),
  `<?xml version="1.0" encoding="utf-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${[...types]
    .map(([e, t]) => `<Default Extension="${xml(e)}" ContentType="${xml(t)}"/>`)
    .join("")}</Types>\n`,
);

// 6) zip(Windows 기본 bsdtar). 경로 구분자는 '/'
console.log("VSIX(zip)…");
const tar = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe");
run(tar, ["--format", "zip", "-c", "-f", vsix, "-C", stage, "extension.vsixmanifest", "[Content_Types].xml", "extension"]);

// 7) 해시
const sha = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const manifest = {
  name: pkg.name,
  version: pkg.version,
  commit,
  vsix: path.basename(vsix),
  sha256: sha(vsix),
  bytes: statSync(vsix).size,
  files: Object.fromEntries(files.map((f) => [path.relative(stage, f).replace(/\\/g, "/"), sha(f)])),
};
writeFileSync(path.join(releaseDir, `${name}.MANIFEST.json`), `${JSON.stringify(manifest, null, 2)}\n`);
cpSync(path.join(root, "docs", "vscode", "INSTALL.md"), path.join(releaseDir, `${name}.INSTALL.md`));
rmSync(stage, { recursive: true, force: true });
console.log(`완료: ${vsix} (${(manifest.bytes / 1024 / 1024).toFixed(1)} MB, SHA-256 ${manifest.sha256})`);
