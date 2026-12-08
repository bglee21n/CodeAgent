#!/usr/bin/env node
/**
 * 반입 패키지에 넣을 실행 파일(node.exe, MinGit)을 받고 확인한다.
 *
 *   node scripts/vendor.mjs fetch    받기 → SHA-256 확인 → vendor/<이름>/ 에 풀기
 *   node scripts/vendor.mjs verify   풀린 실행 파일이 고정 버전을 출력하는지 확인
 *
 * 해시가 vendor/vendor.lock.json 과 다르면 풀지 않고 실패한다.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, copyFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vendorDir = path.join(root, "vendor");
const downloadDir = path.join(vendorDir, "downloads");
const lock = JSON.parse(readFileSync(path.join(vendorDir, "vendor.lock.json"), "utf8"));
const entries = Object.entries(lock).filter(([name]) => !name.startsWith("$"));

export async function sha256(file) {
  const hash = createHash("sha256");
  await pipeline(createReadStream(file), hash);
  return hash.digest("hex");
}

/** Windows 기본 bsdtar 는 zip 을 푼다. Git Bash 의 GNU tar 는 못 풀므로 경로를 고정한다. */
function systemTar() {
  const systemRoot = process.env.SystemRoot ?? "C:\\Windows";
  return path.join(systemRoot, "System32", "tar.exe");
}

function extract(zip, dest) {
  mkdirSync(dest, { recursive: true });
  const result = spawnSync(systemTar(), ["-xf", zip, "-C", dest], { stdio: "inherit" });
  if (result.status !== 0) throw new Error(`압축 풀기 실패: ${zip}`);
}

async function download(url, file) {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok || response.body === null) throw new Error(`받기 실패 ${response.status}: ${url}`);
  const partial = `${file}.part`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  renameSync(partial, file);
}

async function fetchOne(name, spec) {
  mkdirSync(downloadDir, { recursive: true });
  const zip = path.join(downloadDir, path.basename(new URL(spec.url).pathname));
  if (!existsSync(zip) || (await sha256(zip)) !== spec.sha256) {
    console.log(`[${name}] 받는 중: ${spec.url}`);
    await download(spec.url, zip);
  }
  const actual = await sha256(zip);
  if (actual !== spec.sha256) {
    rmSync(zip, { force: true });
    throw new Error(`[${name}] SHA-256 불일치: 기대 ${spec.sha256}, 실제 ${actual}`);
  }
  console.log(`[${name}] SHA-256 확인: ${actual}`);

  const target = path.join(vendorDir, name);
  rmSync(target, { recursive: true, force: true });
  if (spec.extract === "*") {
    extract(zip, target);
  } else {
    const temp = mkdtempSync(path.join(downloadDir, `${name}-`));
    try {
      extract(zip, temp);
      mkdirSync(target, { recursive: true });
      for (const [to, from] of Object.entries(spec.extract)) {
        copyFileSync(path.join(temp, from), path.join(target, to));
      }
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  }
  writeFileSync(path.join(target, ".vendor.json"), `${JSON.stringify({ version: spec.version, sha256: spec.sha256 }, null, 2)}\n`);
  console.log(`[${name}] ${spec.version} → ${path.relative(root, target)}`);
}

function verifyOne(name, spec) {
  const target = path.join(vendorDir, name);
  const marker = path.join(target, ".vendor.json");
  if (!existsSync(marker)) return `[${name}] 없음 — npm run vendor:fetch 를 먼저 실행하세요`;
  const recorded = JSON.parse(readFileSync(marker, "utf8"));
  if (recorded.sha256 !== spec.sha256) return `[${name}] 잠금 파일과 다른 판이 풀려 있음 — 다시 fetch 하세요`;
  const result = spawnSync(path.join(target, spec.check.exe), spec.check.args, { encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" } });
  const output = (result.stdout ?? "").trim();
  if (result.status !== 0 || output !== spec.check.expect) {
    return `[${name}] 버전 확인 실패: 기대 "${spec.check.expect}", 실제 "${output || result.error?.message || result.stderr}"`;
  }
  console.log(`[${name}] ${output}`);
  return undefined;
}

async function main() {
  const [command] = process.argv.slice(2);
  if (process.platform !== "win32") {
    console.log("vendor: Windows 전용 실행 파일이라 이 플랫폼에서는 건너뜁니다.");
    return 0;
  }
  if (command === "fetch") {
    for (const [name, spec] of entries) await fetchOne(name, spec);
    return 0;
  }
  if (command === "verify") {
    const failures = entries.map(([name, spec]) => verifyOne(name, spec)).filter(Boolean);
    failures.forEach((f) => console.error(f));
    return failures.length === 0 ? 0 : 1;
  }
  console.error("사용법: node scripts/vendor.mjs fetch|verify");
  return 2;
}

if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  main().then(
    (code) => { process.exitCode = code; },
    (error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; },
  );
}
