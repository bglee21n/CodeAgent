import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MANIFEST_FILE, hashTree, listFiles, verifyInstallCommand, verifyTree, type Manifest } from "../src/install.js";

let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "codeagent-install-"));
  mkdirSync(path.join(root, "app"));
  mkdirSync(path.join(root, "eval", "tasks"), { recursive: true });
  writeFileSync(path.join(root, "app", "codeagent.mjs"), "console.log(1)\n");
  writeFileSync(path.join(root, "eval", "tasks", "한글.json"), "{}\n");
  writeFileSync(path.join(root, "agent.cmd"), "@echo off\r\n");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function manifest(): Manifest {
  return { name: "codeagent", version: "0.1.0", commit: "abc", builtAt: "t", components: { node: "24" }, files: hashTree(root) };
}

describe("반입 패키지 해시", () => {
  it("파일 목록은 / 구분·이름 순이고 MANIFEST 자신은 뺀다", () => {
    writeFileSync(path.join(root, MANIFEST_FILE), "{}");
    expect(listFiles(root)).toEqual(["agent.cmd", "app/codeagent.mjs", "eval/tasks/한글.json"]);
  });

  it("손상·누락·추가를 찾는다", () => {
    const m = manifest();
    expect(verifyTree(root, m)).toEqual({ missing: [], changed: [], extra: [] });
    writeFileSync(path.join(root, "agent.cmd"), "@echo on\r\n");
    rmSync(path.join(root, "eval", "tasks", "한글.json"));
    writeFileSync(path.join(root, "extra.txt"), "x");
    expect(verifyTree(root, m)).toEqual({ missing: ["eval/tasks/한글.json"], changed: ["agent.cmd"], extra: ["extra.txt"] });
  });

  it("verify-install: 이상 없으면 0, 손상이면 1, MANIFEST 가 없으면 2", () => {
    const lines: string[] = [];
    const io = { out: (l: string) => lines.push(l), err: (l: string) => lines.push(l) };
    expect(verifyInstallCommand([root], io)).toBe(2);
    writeFileSync(path.join(root, MANIFEST_FILE), JSON.stringify(manifest()));
    expect(verifyInstallCommand([root], io)).toBe(0);
    expect(lines).toContain("이상 없음");
    writeFileSync(path.join(root, "app", "codeagent.mjs"), "tampered");
    expect(verifyInstallCommand([root], io)).toBe(1);
    expect(lines).toContain("  해시 다름: app/codeagent.mjs");
  });
});
