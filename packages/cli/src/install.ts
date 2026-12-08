/**
 * 반입 패키지의 파일 목록과 해시(1단계 계획 M9). 패키지를 만들 때 MANIFEST.json 을 쓰고,
 * 반입 뒤 `codeagent verify-install` 로 손상·누락을 확인한다.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CliIo } from "./io.js";

export const MANIFEST_FILE = "MANIFEST.json";

export interface Manifest {
  name: "codeagent";
  version: string;
  /** 빌드한 소스의 커밋 */
  commit: string;
  builtAt: string;
  components: Record<string, string>;
  /** 패키지 루트 기준 경로(/ 구분) → SHA-256 */
  files: Record<string, string>;
}

export function sha256File(file: string): string {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

/** 루트 아래 모든 파일(/ 구분, 이름 순). MANIFEST.json 자신은 뺀다 */
export function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const full = path.join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      if (statSync(full).isDirectory()) walk(full, rel);
      else if (rel !== MANIFEST_FILE) out.push(rel);
    }
  };
  walk(root, "");
  return out;
}

export function hashTree(root: string): Record<string, string> {
  return Object.fromEntries(listFiles(root).map((rel) => [rel, sha256File(path.join(root, ...rel.split("/")))]));
}

export interface VerifyResult {
  missing: string[];
  changed: string[];
  /** 목록에 없는 파일(설정·로그를 패키지 안에 두지 않으므로 보통 없다) */
  extra: string[];
}

export function verifyTree(root: string, manifest: Manifest): VerifyResult {
  const result: VerifyResult = { missing: [], changed: [], extra: [] };
  for (const [rel, hash] of Object.entries(manifest.files)) {
    const full = path.join(root, ...rel.split("/"));
    if (!existsSync(full)) result.missing.push(rel);
    else if (sha256File(full) !== hash) result.changed.push(rel);
  }
  const known = new Set(Object.keys(manifest.files));
  result.extra = listFiles(root).filter((rel) => !known.has(rel));
  return result;
}

/** 실행 중인 번들(app/codeagent.mjs)의 한 단계 위 = 패키지 루트 */
export function packageRoot(): string | undefined {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 3; i++) {
    if (existsSync(path.join(dir, MANIFEST_FILE))) return dir;
    dir = path.dirname(dir);
  }
  return undefined;
}

export function verifyInstallCommand(args: readonly string[], io: CliIo): number {
  const root = args[0] ?? packageRoot();
  if (root === undefined || !existsSync(path.join(root, MANIFEST_FILE))) {
    io.err("MANIFEST.json 을 찾지 못했습니다. 반입 패키지에서 실행하거나 패키지 폴더를 인자로 주세요.");
    return 2;
  }
  const manifest = JSON.parse(readFileSync(path.join(root, MANIFEST_FILE), "utf8")) as Manifest;
  const result = verifyTree(root, manifest);
  io.out(`codeagent ${manifest.version} (커밋 ${manifest.commit}, ${manifest.builtAt})`);
  for (const [name, version] of Object.entries(manifest.components)) io.out(`  ${name} ${version}`);
  io.out(`파일 ${Object.keys(manifest.files).length}개 확인`);
  for (const rel of result.missing) io.out(`  누락: ${rel}`);
  for (const rel of result.changed) io.out(`  해시 다름: ${rel}`);
  for (const rel of result.extra) io.out(`  목록에 없는 파일: ${rel}`);
  const ok = result.missing.length === 0 && result.changed.length === 0;
  io.out(ok ? "이상 없음" : "손상되었거나 빠진 파일이 있습니다. 패키지를 다시 반입하세요.");
  return ok ? 0 : 1;
}
