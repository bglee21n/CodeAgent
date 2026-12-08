#!/usr/bin/env node
/**
 * 모델 게이트웨이 반입 패키지(2단계 계획 M16). 게이트웨이는 모델 서버 쪽 장비에 따로 설치·갱신한다.
 *
 *   npm run package:gateway                         win-x64 와 linux-x64(둘 다 vendor 에 있어야)
 *   npm run package:gateway -- --os win             한 OS 만(모델 서버 OS 가 정해지면 그 OS 만)
 *   npm run package:gateway -- --allow-dirty        커밋하지 않은 변경이 있어도(시험용)
 *
 * 결과: release/codeagent-gateway-<버전>-<os>/ 와 .zip
 *   app/codeagent-gateway.mjs   게이트웨이 한 파일 번들(의존성은 zod 하나)
 *   node.exe 또는 node          동봉 Node.js(시스템 Node.js 는 쓰지 않는다)
 *   gateway.cmd / gateway.sh    실행 스크립트(설정 파일은 이 폴더의 gateway.json)
 *   gateway.example.json        설정 예시
 *   service/                    서비스 등록 예시(Windows 작업 스케줄러 / systemd)
 *   INSTALL.md                  설치 점검 목록
 *   licenses/, MANIFEST.json    라이선스 고지, 파일별 SHA-256
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { rolldown } from "rolldown";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const argv = process.argv.slice(2);
const allowDirty = argv.includes("--allow-dirty");
const osArg = argv.includes("--os") ? argv[argv.indexOf("--os") + 1] : "both";
if (!["win", "linux", "both"].includes(osArg ?? "")) throw new Error("--os 는 win·linux·both 중 하나입니다");
const targets = osArg === "both" ? ["win", "linux"] : [osArg];
const lock = JSON.parse(readFileSync(path.join(root, "vendor", "vendor.lock.json"), "utf8"));

const NODE = {
  win: { lock: "node", dir: path.join(root, "vendor", "node"), exe: "node.exe", platform: "win-x64" },
  linux: { lock: "node-linux-x64", dir: path.join(root, "vendor", "node-linux-x64"), exe: "node", platform: "linux-x64" },
};

function run(exe, args, options = {}) {
  const result = spawnSync(exe, args, { cwd: root, encoding: "utf8", shell: false, ...options });
  if (result.status !== 0) throw new Error(`${exe} ${args.join(" ")} 실패\n${result.stdout ?? ""}${result.stderr ?? ""}`);
  return (result.stdout ?? "").trim();
}

function gitText(args) {
  const git = path.join(root, "vendor", "mingit", "cmd", "git.exe");
  return run(existsSync(git) ? git : "git", args);
}

/** .cmd 는 CRLF(cmd.exe), .ps1 은 UTF-8 BOM + CRLF(PowerShell 5.1 이 BOM 없는 파일을 cp949 로 읽는다) */
function writeCrlf(file, text, bom = false) {
  writeFileSync(file, `${bom ? "\uFEFF" : ""}${text.replace(/\r?\n/g, "\r\n")}`);
}
/** .sh·systemd 유닛은 LF */
function writeLf(file, text, mode) {
  writeFileSync(file, text.replace(/\r\n/g, "\n"));
  if (mode !== undefined && process.platform !== "win32") chmodSync(file, mode);
}

// 1) 소스 상태·준비물
const commit = gitText(["rev-parse", "--short", "HEAD"]);
const dirty = gitText(["status", "--porcelain"]) !== "";
if (dirty && !allowDirty) throw new Error("커밋하지 않은 변경이 있습니다. 커밋한 뒤 만들거나 --allow-dirty 로 시험용 패키지를 만드세요.");
for (const os of targets) {
  const spec = NODE[os];
  if (lock[spec.lock] === undefined || !existsSync(path.join(spec.dir, spec.exe))) {
    throw new Error(
      `${spec.platform} 용 node 가 없습니다(vendor.lock.json 의 "${spec.lock}" 과 vendor/${path.basename(spec.dir)}/${spec.exe}). ` +
        `반입 승인을 받은 뒤 node scripts/vendor.mjs fetch 로 받거나, --os ${os === "win" ? "linux" : "win"} 로 다른 OS 만 만드세요.`,
    );
  }
}
const version = JSON.parse(readFileSync(path.join(root, "packages", "gateway", "package.json"), "utf8")).version;

console.log("빌드(tsc -b)…");
run(process.execPath, [path.join(root, "node_modules", "typescript", "bin", "tsc"), "-b"]);

// 2) 번들(OS 와 무관하게 한 번)
console.log("번들(rolldown)…");
const staging = path.join(root, "release", ".gateway-bundle");
rmSync(staging, { recursive: true, force: true });
const bundle = await rolldown({ input: path.join(root, "packages", "gateway", "dist", "cli.js"), platform: "node", logLevel: "warn" });
const { output } = await bundle.write({ file: path.join(staging, "codeagent-gateway.mjs"), format: "esm", sourcemap: false });
await bundle.close();
const thirdParty = new Map();
for (const id of output.flatMap((c) => (c.type === "chunk" ? c.moduleIds : []))) {
  const m = id.replace(/\\/g, "/").match(/^(.*\/node_modules\/((?:@[^/]+\/)?[^/]+))\/(?!.*\/node_modules\/)/);
  if (m && !m[2].startsWith("@codeagent/")) thirdParty.set(m[2], m[1]);
}
const { EXAMPLE_CONFIG } = await import(pathToFileURL(path.join(root, "packages", "gateway", "dist", "config.js")).href);
const { hashTree, MANIFEST_FILE } = await import(pathToFileURL(path.join(root, "packages", "cli", "dist", "install.js")).href);

for (const os of targets) {
  const spec = NODE[os];
  const name = `codeagent-gateway-${version}-${spec.platform}`;
  const releaseDir = path.join(root, "release");
  const out = path.join(releaseDir, name);
  rmSync(out, { recursive: true, force: true });
  rmSync(`${out}.zip`, { force: true });
  mkdirSync(path.join(out, "app"), { recursive: true });
  mkdirSync(path.join(out, "service"), { recursive: true });
  console.log(`[${spec.platform}] 파일 모으기…`);

  cpSync(path.join(staging, "codeagent-gateway.mjs"), path.join(out, "app", "codeagent-gateway.mjs"));
  cpSync(path.join(spec.dir, spec.exe), path.join(out, spec.exe));
  if (os === "linux") chmodSync(path.join(out, spec.exe), 0o755);
  writeFileSync(path.join(out, "gateway.example.json"), `${JSON.stringify(EXAMPLE_CONFIG, null, 2)}\n`);
  cpSync(path.join(root, "docs", "gateway", "INSTALL.md"), path.join(out, "INSTALL.md"));

  if (os === "win") {
    writeCrlf(
      path.join(out, "gateway.cmd"),
      [
        "@echo off",
        "rem codeagent-gateway - 같은 폴더의 node.exe 와 gateway.json 으로 실행한다.",
        "rem   gateway.cmd serve | token add <사용자> | token list | token revoke <사용자> | config check",
        "setlocal",
        'if not defined CODEAGENT_GATEWAY_CONFIG set "CODEAGENT_GATEWAY_CONFIG=%~dp0gateway.json"',
        '"%~dp0node.exe" "%~dp0app\\codeagent-gateway.mjs" %*',
        "exit /b %ERRORLEVEL%",
        "",
      ].join("\n"),
    );
    writeCrlf(
      path.join(out, "service", "register-task.ps1"),
      [
        "# 게이트웨이를 Windows 작업 스케줄러에 등록한다(부팅 시 시작, 실패하면 1분 뒤 다시 — 최대 999회).",
        "# 관리자 PowerShell 에서: .\\service\\register-task.ps1 -Account 'DOMAIN\\svc-codeagent'",
        "# 계정은 이 폴더(tokens.json·logs)에 쓰기 권한만 있는 전용 계정을 쓴다. 암호는 등록 때 한 번 묻는다.",
        "param(",
        "  [Parameter(Mandatory = $true)][string]$Account,",
        "  [string]$TaskName = 'CodeAgentGateway'",
        ")",
        "$ErrorActionPreference = 'Stop'",
        "$dir = Split-Path -Parent $PSScriptRoot",
        "$action = New-ScheduledTaskAction -Execute (Join-Path $dir 'gateway.cmd') -Argument 'serve' -WorkingDirectory $dir",
        "$trigger = New-ScheduledTaskTrigger -AtStartup",
        "$settings = New-ScheduledTaskSettingsSet -RestartInterval (New-TimeSpan -Minutes 1) -RestartCount 999 -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable",
        "$credential = Get-Credential -UserName $Account -Message '게이트웨이를 실행할 계정의 암호'",
        "Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -User $Account -Password $credential.GetNetworkCredential().Password -RunLevel Limited | Out-Host",
        "Start-ScheduledTask -TaskName $TaskName",
        "Write-Host \"등록했습니다: $TaskName (상태: Get-ScheduledTask -TaskName $TaskName)\"",
        "",
      ].join("\n"),
      true,
    );
  } else {
    writeLf(
      path.join(out, "gateway.sh"),
      [
        "#!/bin/sh",
        "# codeagent-gateway - 같은 폴더의 node 와 gateway.json 으로 실행한다.",
        "#   ./gateway.sh serve | token add <사용자> | token list | token revoke <사용자> | config check",
        'dir="$(cd "$(dirname "$0")" && pwd)"',
        ': "${CODEAGENT_GATEWAY_CONFIG:=$dir/gateway.json}"',
        "export CODEAGENT_GATEWAY_CONFIG",
        'exec "$dir/node" "$dir/app/codeagent-gateway.mjs" "$@"',
        "",
      ].join("\n"),
      0o755,
    );
    writeLf(
      path.join(out, "service", "codeagent-gateway.service"),
      [
        "# systemd 유닛 예시. /opt/codeagent-gateway 에 풀고 전용 계정(codeagent)을 만든 뒤:",
        "#   sudo cp service/codeagent-gateway.service /etc/systemd/system/",
        "#   sudo systemctl daemon-reload && sudo systemctl enable --now codeagent-gateway",
        "[Unit]",
        "Description=codeagent model gateway",
        "After=network-online.target",
        "Wants=network-online.target",
        "",
        "[Service]",
        "Type=simple",
        "User=codeagent",
        "Group=codeagent",
        "WorkingDirectory=/opt/codeagent-gateway",
        "Environment=CODEAGENT_GATEWAY_CONFIG=/opt/codeagent-gateway/gateway.json",
        "ExecStart=/opt/codeagent-gateway/node /opt/codeagent-gateway/app/codeagent-gateway.mjs serve",
        "Restart=on-failure",
        "RestartSec=5",
        "# 토큰 파일·로그만 쓴다",
        "NoNewPrivileges=true",
        "ProtectSystem=strict",
        "ProtectHome=true",
        "PrivateTmp=true",
        "ReadWritePaths=/opt/codeagent-gateway",
        "",
        "[Install]",
        "WantedBy=multi-user.target",
        "",
      ].join("\n"),
    );
  }

  // 라이선스
  const licenseDir = path.join(out, "licenses");
  mkdirSync(licenseDir, { recursive: true });
  cpSync(path.join(spec.dir, "LICENSE"), path.join(licenseDir, "node.js-LICENSE.txt"));
  const notices = ["codeagent-gateway 반입 패키지에 포함된 제3자 소프트웨어", "", `- Node.js ${lock[spec.lock].version} (${lock[spec.lock].license}) — licenses/node.js-LICENSE.txt`, "", "app/codeagent-gateway.mjs 에 함께 묶인 npm 패키지:", ""];
  for (const [pkgName, dir] of [...thirdParty].sort()) {
    const pkg = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
    const licenseFile = ["LICENSE", "LICENSE.md", "LICENSE.txt", "license"].map((f) => path.join(dir, f)).find((f) => existsSync(f));
    if (licenseFile === undefined) throw new Error(`라이선스 파일이 없습니다: ${pkgName}`);
    notices.push(`===== ${pkgName} ${pkg.version} (${pkg.license}) =====`, "", readFileSync(licenseFile, "utf8").trim(), "");
  }
  writeFileSync(path.join(licenseDir, "THIRD-PARTY-NOTICES.txt"), `${notices.join("\n")}\n`);

  const manifest = {
    name: "codeagent-gateway",
    version,
    platform: spec.platform,
    commit: dirty ? `${commit}-dirty` : commit,
    builtAt: new Date().toISOString(),
    components: {
      node: lock[spec.lock].version,
      ...Object.fromEntries([...thirdParty.keys()].sort().map((n) => [n, JSON.parse(readFileSync(path.join(thirdParty.get(n), "package.json"), "utf8")).version])),
    },
    files: hashTree(out),
  };
  writeFileSync(path.join(out, MANIFEST_FILE), `${JSON.stringify(manifest, null, 2)}\n`);

  // 확인(이 PC 에서 돌릴 수 있는 OS 만): 동봉 node 로 번들이 돌고 예시 설정이 통과하는지
  if ((os === "win") === (process.platform === "win32")) {
    const env = { ...process.env, CODEAGENT_GATEWAY_CONFIG: path.join(out, "gateway.example.json") };
    console.log(run(path.join(out, spec.exe), [path.join(out, "app", "codeagent-gateway.mjs"), "config", "check"], { cwd: out, env }));
  } else {
    console.log(`[${spec.platform}] 이 PC 에서는 실행 확인을 건너뜁니다(대상 OS 에서 INSTALL.md 1번).`);
  }

  const tar = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
  run(tar, ["-a", "-cf", `${out}.zip`, "-C", releaseDir, name]);
  console.log(`완료: ${out}.zip`);
}
rmSync(staging, { recursive: true, force: true });
