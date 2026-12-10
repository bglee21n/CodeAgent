import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import iconv from "iconv-lite";
import { afterEach, describe, expect, it } from "vitest";
import { findBundledGit } from "../../src/checkpoint/git.js";
import { CheckpointStore, needsCheckpoint } from "../../src/checkpoint/store.js";
import { ProjectFs } from "../../src/fs/project-fs.js";
import { settings, tempProject, type TempProject } from "../helpers/project.js";

const gitExe = findBundledGit();
const windows = process.platform === "win32";

/** 폴더 전체(.git·.svn 포함)의 파일 → 해시. 링크는 따라가지 않는다. */
function fingerprint(root: string): Record<string, string> {
  const result: Record<string, string> = {};
  const visit = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = path.join(dir, name);
      const rel = prefix === "" ? name : `${prefix}/${name}`;
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        result[`${rel}/`] = "dir";
        visit(abs, rel);
      } else {
        result[rel] = createHash("sha256").update(readFileSync(abs)).digest("hex");
      }
    }
  };
  visit(root, "");
  return result;
}

const FILES = {
  "src/App.java": iconv.encode("// 주문 처리\r\nclass App {}\r\n", "cp949"),
  "src/util/strings.ts": "export const a = 1;\n",
  "docs/readme.md": "# 문서\r\n",
  "bin/data.bin": Buffer.from([0, 1, 2, 3, 255]),
  ".gitattributes": "* text=auto eol=lf\n",
  ".env": "SECRET=1\n",
  "node_modules/lib/index.js": "module.exports = 1;\n",
};

let project: TempProject | undefined;
afterEach(() => {
  project?.cleanup();
  project = undefined;
});

async function open(p: TempProject): Promise<CheckpointStore> {
  if (gitExe === undefined) throw new Error("동봉 MinGit 이 없습니다(npm run vendor:fetch)");
  const fs = new ProjectFs(p.root, { files: settings.files });
  return CheckpointStore.open({ fs, gitExe, gitDir: path.join(p.base, "data", "checkpoints"), maxFileBytes: 1024 * 1024 });
}

function userGit(cwd: string, ...args: string[]): void {
  const r = spawnSync(gitExe ?? "git", ["-c", "user.name=u", "-c", "user.email=u@x", "-c", "core.autocrlf=false", ...args], {
    cwd,
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr);
}

/** 수정 → 테스트가 파일 생성 → 복원 */
async function scenario(p: TempProject): Promise<void> {
  const store = await open(p);
  const before = fingerprint(p.root);
  const start = await store.snapshot("작업 시작");
  expect(start.created).toBe(true);

  writeFileSync(p.file("src/App.java"), iconv.encode("// 주문 처리 수정\r\nclass App { int x; }\r\n", "cp949"));
  unlinkSync(p.file("docs/readme.md"));
  mkdirSync(p.file("test-reports/run1"), { recursive: true });
  writeFileSync(p.file("test-reports/run1/result.xml"), "<ok/>");
  writeFileSync(p.file("src/util/new.ts"), "export const b = 2;\n");
  writeFileSync(p.file(".env"), "SECRET=changed\n");

  const after = await store.snapshot("테스트 후");
  expect(after.created).toBe(true);
  const stat = await store.diff(start.checkpoint.id, after.checkpoint.id, { stat: true });
  expect(stat).toContain("src/App.java");
  expect(stat).toContain("test-reports/run1/result.xml");
  expect(stat).not.toContain(".env");

  const restored = await store.restore(start.checkpoint.id);
  expect(restored.deleted.sort()).toEqual(["src/util/new.ts", "test-reports/run1/result.xml"]);
  expect(restored.written).toBe(2);
  // .env 는 .agentignore 대상이라 체크포인트가 다루지 않는다
  writeFileSync(p.file(".env"), "SECRET=1\n");
  expect(fingerprint(p.root)).toEqual(before);

  // 복원도 되돌릴 수 있다
  await store.restore(restored.safety.id);
  expect(existsSync(p.file("test-reports/run1/result.xml"))).toBe(true);
  expect(existsSync(p.file("docs/readme.md"))).toBe(false);
}

describe.runIf(windows)("체크포인트(그림자 Git, 동봉 MinGit)", () => {
  it("동봉 MinGit 을 찾는다(시스템 PATH 를 보지 않는다)", () => {
    expect(gitExe).toMatch(/mingit[\\/]cmd[\\/]git\.exe$/i);
  });

  it("형상 관리 없는 폴더", async () => {
    project = tempProject(FILES);
    await scenario(project);
  }, 60000);

  it("Git 작업 사본 — 사용자의 .git 은 바뀌지 않는다", async () => {
    project = tempProject(FILES);
    userGit(project.root, "init", "-q");
    userGit(project.root, "add", "-A");
    userGit(project.root, "commit", "-q", "-m", "init");
    await scenario(project);
  }, 60000);

  it("SVN 작업 사본 — .svn 은 바뀌지 않는다", async () => {
    project = tempProject({ ...FILES, ".svn/wc.db": Buffer.from("SQLite format 3\0"), ".svn/entries": "12\n" });
    await scenario(project);
  }, 60000);

  it("바뀐 것이 없으면 새 체크포인트를 만들지 않고, 큰 파일은 빼고 알린다", async () => {
    project = tempProject({ "a.txt": "a", "big.bin": Buffer.alloc(2 * 1024 * 1024) });
    const store = await open(project);
    const first = await store.snapshot("1");
    expect(first.skippedLarge).toEqual(["big.bin"]);
    const second = await store.snapshot("2");
    expect(second.created).toBe(false);
    expect(second.checkpoint.id).toBe(first.checkpoint.id);
    expect((await store.list()).map((c) => c.label)).toEqual(["1"]);
  }, 60000);

  it("검색 제외(.gitignore) 파일도 파일 도구가 고치면 되돌린다 — 고정 전 체크포인트로는 지우지 않는다(PRD 15.4)", async () => {
    project = tempProject({ ".gitignore": "local.cfg\ndist/\n", "local.cfg": "a\n", "dist/x.js": "x\n", "src/a.ts": "1\n" });
    const store = await open(project);
    const start = await store.snapshot("작업 시작");
    expect(await store.file(start.checkpoint.id, "local.cfg")).toBeUndefined();

    // 파일 도구가 local.cfg 를 고치고 dist/new.js 를 만들기 직전
    const pinned = await store.snapshot("단계 1: edit_file", ["local.cfg", "dist/new.js", ".env"]);
    expect(pinned.created).toBe(true);
    expect((await store.file(pinned.checkpoint.id, "local.cfg"))?.toString()).toBe("a\n");
    expect(await store.file(pinned.checkpoint.id, ".env")).toBeUndefined();
    writeFileSync(project.file("local.cfg"), "b\n");
    writeFileSync(project.file("dist/new.js"), "n\n");

    const restored = await store.restore(pinned.checkpoint.id);
    expect(readFileSync(project.file("local.cfg"), "utf8")).toBe("a\n");
    expect(existsSync(project.file("dist/new.js"))).toBe(false);
    expect(restored.deleted).toEqual(["dist/new.js"]);
    expect(readFileSync(project.file("dist/x.js"), "utf8")).toBe("x\n");

    // 고정 전 체크포인트(작업 시작)에는 local.cfg 가 없다 — 그때 있었는지 모르므로 지우지 않는다
    writeFileSync(project.file("local.cfg"), "c\n");
    const back = await store.restore(start.checkpoint.id);
    expect(back.deleted).not.toContain("local.cfg");
    expect(readFileSync(project.file("local.cfg"), "utf8")).toBe("c\n");
  });

  it("프로젝트 폴더에는 아무것도 만들지 않는다", async () => {
    project = tempProject({ "a.txt": "a" });
    const store = await open(project);
    await store.snapshot("1");
    expect(readdirSync(project.root)).toEqual(["a.txt"]);
  }, 60000);

  it("파일 수천 개 프로젝트의 체크포인트 시간", async () => {
    const files: Record<string, string> = {};
    for (let i = 0; i < 3000; i++) files[`src/m${i % 30}/f${i}.ts`] = `export const v${i} = ${i};\n`.repeat(20);
    project = tempProject(files);
    const store = await open(project);
    const first = await store.snapshot("처음");
    writeFileSync(project.file("src/m1/f1.ts"), "changed\n");
    const second = await store.snapshot("한 파일 수정 뒤");
    const third = await store.snapshot("변경 없음");
    const restore = Date.now();
    await store.restore(first.checkpoint.id);
    const restoreMs = Date.now() - restore;
    console.log(
      `[체크포인트 3000파일] 처음 ${first.durationMs}ms, 한 파일 수정 뒤 ${second.durationMs}ms, 변경 없음 ${third.durationMs}ms, 복원 ${restoreMs}ms`,
    );
    expect(readFileSync(project.file("src/m1/f1.ts"), "utf8")).toBe(files["src/m1/f1.ts"]);
    rmSync(project.file("src"), { recursive: true, force: true });
  }, 120000);
});

describe("needsCheckpoint", () => {
  it("read 만 체크포인트 없이 실행한다", () => {
    expect(needsCheckpoint("read")).toBe(false);
    for (const g of ["write", "write_protected", "verify", "exec", "network", "destructive"] as const) expect(needsCheckpoint(g)).toBe(true);
  });
});
