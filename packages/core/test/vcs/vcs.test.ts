import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import iconv from "iconv-lite";
import { afterEach, describe, expect, it } from "vitest";
import { ProjectFs } from "../../src/fs/project-fs.js";
import { parseJsonc, xmlDecode } from "../../src/vcs/exec.js";
import { detectVcs, findGit, findSvn, openVcs, vscodeSvnPath } from "../../src/vcs/open.js";
import { withLockRetry } from "../../src/vcs/svn.js";
import { operationGrade, VcsError, type VcsAdapter } from "../../src/vcs/types.js";
import { vcsCommitTool, vcsDiffTool, vcsStatusTool } from "../../src/tools/vcs-tools.js";
import { settings } from "../helpers/project.js";

const svnExe = findSvn(settings);
const svnadmin = svnExe === undefined ? undefined : path.join(path.dirname(svnExe), "svnadmin.exe");
const gitExe = findGit();

let base: string | undefined;
afterEach(() => {
  if (base !== undefined) rmSync(base, { recursive: true, force: true });
  base = undefined;
});

function run(exe: string, args: string[], cwd: string): string {
  const r = spawnSync(exe, args, { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${exe} ${args.join(" ")}: ${r.stderr}`);
  return r.stdout;
}

const APP_JAVA = iconv.encode("// 주문 처리\r\nclass App {}\r\n", "cp949");

function writeProjectFiles(root: string): void {
  mkdirSync(path.join(root, "src"), { recursive: true });
  writeFileSync(path.join(root, "src", "App.java"), APP_JAVA);
  writeFileSync(path.join(root, "한글.txt"), "가나다\n");
  writeFileSync(path.join(root, ".env"), "SECRET=1\n");
}

function open(root: string): { fs: ProjectFs; vcs: VcsAdapter } {
  const fs = new ProjectFs(root, { files: settings.files });
  const result = openVcs(fs, settings);
  if (result.adapter === undefined) throw new Error(result.message ?? "형상 관리 없음");
  return { fs, vcs: result.adapter };
}

/** 두 형상 관리에 공통인 시나리오 */
async function commonOperations(root: string, commitEnv: (file: string) => void): Promise<void> {
  const { fs, vcs } = open(root);
  // 처음: 모두 새 파일
  const initial = await vcs.status();
  expect(initial.every((e) => e.kind === "untracked")).toBe(true);

  const first = await vcs.commit("첫 커밋 — 한글 메시지", ["src/App.java", "한글.txt", ".env"]);
  expect(first.revision).not.toBe("");
  expect(first.added.sort()).toEqual(["src/App.java", "한글.txt"]);
  // .env 는 .agentignore 대상이라 커밋에서 빠졌다. 사람이 직접 커밋해 둔다.
  commitEnv(".env");

  writeFileSync(path.join(root, "src", "App.java"), iconv.encode("// 주문 처리 수정\r\nclass App {}\r\n", "cp949"));
  writeFileSync(path.join(root, ".env"), "SECRET=2\n");
  writeFileSync(path.join(root, "new.txt"), "new\n");

  const status = await vcs.status();
  expect(status).toContainEqual({ path: "src/App.java", kind: "modified" });
  expect(status).toContainEqual({ path: "new.txt", kind: "untracked" });

  const diff = await vcs.diff();
  expect(diff).toContain("+// 주문 처리 수정");
  expect(diff).toContain("# 추적하지 않는 새 파일: new.txt");
  expect(diff).not.toContain("SECRET");

  const log = await vcs.log(5);
  expect(log[log.length - 1]?.message).toBe("첫 커밋 — 한글 메시지");

  const info = await vcs.info();
  expect(info.revision).not.toBe("");

  expect(await vcs.revert(["src/App.java", "new.txt", "../outside.txt"])).toEqual(["src/App.java"]);
  expect(readFileSync(path.join(root, "src", "App.java")).equals(APP_JAVA)).toBe(true);

  // 도구로 부르기
  const ctx = { fs, settings, vcs };
  expect((await vcsStatusTool.run({}, ctx)).output).toContain("새 파일(추적 안 함)\tnew.txt");
  expect((await vcsStatusTool.run({}, ctx)).output).not.toContain(".env");
  expect((await vcsDiffTool.run({ paths: ["new.txt"] }, ctx)).output).toContain("new.txt");
  expect(vcsCommitTool.classify({ message: "m", paths: ["new.txt"] }, ctx)).toMatchObject({
    grade: vcs.kind === "svn" ? "network" : "exec",
  });
}

describe.runIf(svnExe !== undefined && process.platform === "win32")("SVN 어댑터(svnadmin create · file://)", () => {
  function setup(): string {
    base = mkdtempSync(path.join(tmpdir(), "codeagent-svn-"));
    const repo = path.join(base, "repo");
    run(svnadmin ?? "svnadmin", ["create", repo], base);
    run(svnExe ?? "svn", ["checkout", pathToFileURL(repo).href, path.join(base, "wc"), "--non-interactive", "-q"], base);
    const root = path.join(base, "wc");
    writeProjectFiles(root);
    return root;
  }

  it("감지", () => {
    const root = setup();
    expect(detectVcs(path.join(root, "src"))).toEqual({ kind: "svn", root });
  });

  it("공통 연산", async () => {
    const root = setup();
    await commonOperations(root, (file) => {
      run(svnExe ?? "svn", ["add", file, "--non-interactive", "-q"], root);
      run(svnExe ?? "svn", ["commit", "-m", "env", file, "--non-interactive", "-q"], root);
    });
  }, 60000);

  it("svn:ignore 를 검색 제외에 더한다", async () => {
    const root = setup();
    run(svnExe ?? "svn", ["propset", "svn:ignore", "generated", ".", "--non-interactive", "-q"], root);
    mkdirSync(path.join(root, "generated"));
    writeFileSync(path.join(root, "generated", "out.class"), "x");
    const { fs, vcs } = open(root);
    expect(await vcs.ignored()).toContain("generated");
    expect([...fs.walk()].some((f) => f.rel.startsWith("generated/"))).toBe(true);
    fs.addSearchExclude(await vcs.ignored());
    expect([...fs.walk()].some((f) => f.rel.startsWith("generated/"))).toBe(false);
  }, 60000);
});

describe.runIf(gitExe !== undefined)("Git 어댑터", () => {
  function setup(): string {
    base = mkdtempSync(path.join(tmpdir(), "codeagent-git-"));
    const root = path.join(base, "wc");
    mkdirSync(root);
    run(gitExe ?? "git", ["init", "-q"], root);
    run(gitExe ?? "git", ["config", "user.name", "tester"], root);
    run(gitExe ?? "git", ["config", "user.email", "t@example.com"], root);
    run(gitExe ?? "git", ["config", "core.autocrlf", "false"], root);
    writeProjectFiles(root);
    return root;
  }

  it("감지(하위 폴더에서 위로)", () => {
    const root = setup();
    expect(detectVcs(path.join(root, "src"))).toEqual({ kind: "git", root });
  });

  it("공통 연산", async () => {
    const root = setup();
    await commonOperations(root, (file) => {
      run(gitExe ?? "git", ["add", file], root);
      run(gitExe ?? "git", ["commit", "-q", "-m", "env"], root);
    });
  }, 60000);

  it(".gitignore 무시 경로", async () => {
    const root = setup();
    writeFileSync(path.join(root, ".gitignore"), "build/\n");
    mkdirSync(path.join(root, "build"));
    writeFileSync(path.join(root, "build", "x.o"), "x");
    const { vcs } = open(root);
    expect(await vcs.ignored()).toContain("build/");
  });

  it("상위 폴더가 저장소이고 프로젝트가 하위 폴더면 프로젝트 안만 본다", async () => {
    const root = setup();
    writeFileSync(path.join(root, "outside.txt"), "x");
    const { vcs } = open(path.join(root, "src"));
    const status = await vcs.status();
    expect(status.map((s) => s.path)).toEqual(["App.java"]);
  });
});

describe("도우미", () => {
  it("withLockRetry: E155004 면 정해진 횟수만큼 다시 한다", async () => {
    let calls = 0;
    const sleeps: number[] = [];
    const locked = new VcsError("locked", "svn: E155004: Working copy locked");
    const result = await withLockRetry(
      () => {
        calls++;
        return calls < 3 ? Promise.reject(locked) : Promise.resolve("ok");
      },
      (e) => e instanceof VcsError && e.stderr.includes("E155004"),
      { lockRetries: 3, lockRetryDelayMs: 100 },
      (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    );
    expect(result).toBe("ok");
    expect(sleeps).toEqual([100, 200]);
    await expect(
      withLockRetry(() => Promise.reject(locked), () => true, { lockRetries: 1, lockRetryDelayMs: 0 }, () => Promise.resolve()),
    ).rejects.toBe(locked);
  });

  it("parseJsonc: 주석·끝 쉼표", () => {
    expect(parseJsonc('{\n // 주석\n "svn.path": "C:/a//b", /* 블록 */\n "x": [1,2,],\n}')).toEqual({ "svn.path": "C:/a//b", x: [1, 2] });
  });

  it("vscodeSvnPath: VS Code 사용자 설정의 svn.path", () => {
    base = mkdtempSync(path.join(tmpdir(), "codeagent-appdata-"));
    mkdirSync(path.join(base, "Code", "User"), { recursive: true });
    writeFileSync(path.join(base, "Code", "User", "settings.json"), '{\n  // svn-scm\n  "svn.path": "C:/Tools/svn/bin/svn.exe",\n}');
    expect(vscodeSvnPath({ APPDATA: base })).toBe(path.normalize("C:/Tools/svn/bin/svn.exe"));
    expect(vscodeSvnPath({})).toBeUndefined();
  });

  it("xmlDecode", () => {
    expect(xmlDecode("a &amp;&lt;b&gt; &#44032;")).toBe("a &<b> 가");
  });

  it("연산 등급: SVN 커밋은 원격 반영", () => {
    expect(operationGrade("svn", "commit")).toBe("network");
    expect(operationGrade("git", "commit")).toBe("exec");
    expect(operationGrade("git", "revert")).toBe("destructive");
    expect(operationGrade("svn", "diff")).toBe("read");
    expect(operationGrade("svn", "log")).toBe("read");
    expect(operationGrade("svn", "log", false)).toBe("network");
    expect(operationGrade("git", "log", false)).toBe("read");
  });
});
