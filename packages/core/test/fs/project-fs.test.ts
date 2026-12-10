import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PathError, ProjectFs } from "../../src/fs/project-fs.js";
import { settings, tempProject, type TempProject } from "../helpers/project.js";

const windows = process.platform === "win32";

let project: TempProject;
let fs: ProjectFs;

beforeEach(() => {
  project = tempProject(
    {
      "src/App.java": "class App {}",
      "src/.env.local": "KEY=1",
      ".env": "SECRET=1",
      ".git/config": "[core]",
      "sub/.git/HEAD": "ref",
      ".svn/wc.db": "x",
      "secret/a.txt": "x",
      ".agentignore": "secret/\n",
      ".gitignore": "generated/\n",
      "generated/out.txt": "x",
      "node_modules/lib/index.js": "x",
    },
    { "outside/secret.txt": "밖" },
  );
  fs = new ProjectFs(project.root, { files: settings.files });
});
afterEach(() => project.cleanup());

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    if (error instanceof PathError) return error.code;
    throw error;
  }
  return "ok";
}

describe("ProjectFs.resolve — 안쪽 경로", () => {
  it("상대·절대 경로를 실제 경로와 / 상대 경로로 돌려준다", () => {
    expect(fs.resolve("src/App.java", "read").rel).toBe("src/App.java");
    expect(fs.resolve(project.file("src/App.java"), "write").rel).toBe("src/App.java");
    expect(fs.resolve("src/새파일.ts", "write").rel).toBe("src/새파일.ts");
    expect(fs.resolve("new/dir/x.ts", "write").rel).toBe("new/dir/x.ts");
  });
});

describe("ProjectFs.resolve — 밖으로 나가는 경로", () => {
  it.each(["../outside/secret.txt", "src/../../outside/secret.txt"])("%s", (input) => {
    expect(codeOf(() => fs.resolve(input, "read"))).toBe("outside_project");
  });

  it("프로젝트 밖 절대 경로", () => {
    expect(codeOf(() => fs.resolve(path.join(project.base, "outside", "secret.txt"), "read"))).toBe("outside_project");
  });

  it("밖을 가리키는 정션(디렉터리 링크)을 통과하지 못한다", () => {
    symlinkSync(path.join(project.base, "outside"), project.file("link"), "junction");
    expect(codeOf(() => fs.resolve("link/secret.txt", "read"))).toBe("outside_project");
    expect(codeOf(() => fs.resolve("link/new.txt", "write"))).toBe("outside_project");
  });

  it("밖을 가리키는 파일 심볼릭 링크(권한이 있을 때만)", (ctx) => {
    try {
      symlinkSync(path.join(project.base, "outside", "secret.txt"), project.file("src/link.txt"), "file");
    } catch {
      ctx.skip();
    }
    expect(codeOf(() => fs.resolve("src/link.txt", "read"))).toBe("outside_project");
  });
});

describe.runIf(windows)("ProjectFs.resolve — Windows 별칭 표기", () => {
  it.each([
    ["src/App.java:hidden", "대체 데이터 스트림"],
    ["src/App.java::$DATA", "대체 데이터 스트림"],
    ["\\\\server\\share\\x.txt", "UNC"],
    ["//server/share/x.txt", "UNC"],
    ["\\\\?\\C:\\Windows\\x", "장치 경로"],
    ["\\\\.\\PhysicalDrive0", "장치 경로"],
    [".git./config", "끝 점"],
    ["src/App.java ", "끝 공백"],
    ["nul", "장치"],
    ["src/con.txt", "장치"],
    ["logs/COM1.log", "장치"],
    ["src/a?.txt", "와일드카드"],
  ])("%s 거부(%s)", (input) => {
    expect(codeOf(() => fs.resolve(input, "read"))).toBe("invalid_path");
  });
});

describe("ProjectFs.resolve — 쓰기 금지 이름", () => {
  it.each([".git/config", ".GIT/config", "sub/.git/hooks/pre-commit", ".svn/wc.db", ".agentignore", ".Svn/x"])("%s", (input) => {
    expect(codeOf(() => fs.resolve(input, "write"))).toBe(windows || input === input.toLowerCase() ? "forbidden" : "ok");
  });

  it("읽기는 막지 않는다", () => {
    expect(codeOf(() => fs.resolve(".git/config", "read"))).toBe("ok");
    expect(codeOf(() => fs.resolve(".vscode/settings.json", "read"))).toBe("ok");
  });

  it("에이전트 설정 파일(쓰기 금지 경로, 기본 /.vscode/settings.json)은 쓰지 못한다(PRD 7.2)", () => {
    expect(codeOf(() => fs.resolve(".vscode/settings.json", "write"))).toBe("forbidden");
    expect(codeOf(() => fs.resolve(".vscode/launch.json", "write"))).toBe("ok");
    expect(codeOf(() => fs.resolve("sub/.vscode/settings.json", "write"))).toBe("ok");
  });

  it("프로젝트 루트 자체에는 쓸 수 없다", () => {
    expect(codeOf(() => fs.resolve(".", "write"))).toBe("forbidden");
  });

  it.runIf(windows)("8.3 짧은 이름으로 .git 을 가리켜도 막는다", (ctx) => {
    const gitDir = project.file(".git");
    const short = spawnSync("cmd.exe", ["/d", "/s", "/c", `"for %I in ("${gitDir}") do @echo %~sI"`], {
      encoding: "utf8",
      windowsVerbatimArguments: true,
    }).stdout.trim();
    const shortName = path.basename(short);
    if (shortName.toLowerCase() === ".git") ctx.skip();
    expect(codeOf(() => fs.resolve(`${shortName}/config`, "write"))).toBe("forbidden");
  });
});

describe("ProjectFs — .agentignore", () => {
  it.each([".env", "src/.env.local", "secret/a.txt"])("%s 는 읽기도 막는다", (input) => {
    expect(codeOf(() => fs.resolve(input, "read"))).toBe("ignored");
  });

  it("walk 는 무시 목록·.gitignore·검색 제외·금지 폴더를 건너뛴다", () => {
    const files = [...fs.walk()].map((f) => f.rel).sort();
    expect(files).toEqual([".agentignore", ".gitignore", "src/App.java"]);
  });

  it("walk 는 정션을 따라가지 않는다", () => {
    mkdirSync(project.file("inner"));
    symlinkSync(path.join(project.base, "outside"), project.file("inner/link"), "junction");
    expect([...fs.walk()].some((f) => f.rel.startsWith("inner/link"))).toBe(false);
  });
});
