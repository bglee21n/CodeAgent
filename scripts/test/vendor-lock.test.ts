import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

interface Spec {
  version: string;
  url: string;
  sha256: string;
  extract: string | Record<string, string>;
  check: { exe: string; args: string[]; expect: string };
}

const lock = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../vendor/vendor.lock.json", import.meta.url)), "utf8"),
) as Record<string, Spec | string>;
const specs = Object.entries(lock).filter((e): e is [string, Spec] => !e[0].startsWith("$"));

describe("vendor.lock.json", () => {
  it("node 와 mingit 을 고정한다", () => {
    expect(specs.map(([name]) => name).sort()).toEqual(["mingit", "node"]);
  });

  it.each(specs)("%s: SHA-256 은 소문자 16진수 64자, 주소는 https", (_name, spec) => {
    expect(spec.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(spec.url.startsWith("https://")).toBe(true);
  });

  it("node: 주소·풀 파일·확인 값이 같은 버전을 가리킨다", () => {
    const node = specs.find(([name]) => name === "node")?.[1];
    expect(node).toBeDefined();
    const v = node!.version;
    expect(node!.url).toContain(`/v${v}/node-v${v}-win-x64.zip`);
    expect(node!.extract).toEqual({ "node.exe": `node-v${v}-win-x64/node.exe`, LICENSE: `node-v${v}-win-x64/LICENSE` });
    expect(node!.check.expect).toBe(`v${v}`);
  });

  it("mingit: 태그와 확인 값이 같은 버전을 가리킨다", () => {
    const git = specs.find(([name]) => name === "mingit")?.[1];
    expect(git).toBeDefined();
    expect(git!.url).toContain(`/download/v${git!.version}/MinGit-`);
    expect(git!.url).toMatch(/-64-bit\.zip$/);
    expect(git!.check.expect).toBe(`git version ${git!.version}`);
  });
});
