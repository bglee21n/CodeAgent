import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProjectFs } from "../../src/fs/project-fs.js";
import { detectLanguages, detectSubprojects, ownerOf, ownersOf, subprojectAt, type Subproject } from "../../src/project/subprojects.js";
import { PowerShellParser } from "../../src/shell/ps-parser.js";
import { runCommandTool } from "../../src/tools/shell-tool.js";
import type { ToolContext } from "../../src/tools/types.js";
import { settings, tempProject, type TempProject } from "../helpers/project.js";

const windows = process.platform === "win32";

/** Node(루트, 워크스페이스) + React(web) + Python(api) + 넥사크로(ui) 혼합 저장소 */
const MIXED = {
  "package.json": JSON.stringify({ name: "root", private: true, workspaces: ["web"], scripts: { test: "node -e 0" } }),
  "eslint.config.js": "export default [];",
  "web/package.json": JSON.stringify({ name: "web", scripts: { test: "vitest run" }, dependencies: { react: "^19.0.0" } }),
  "web/src/App.tsx": "export const App = () => null;",
  "web/public/index.html": "<!doctype html>",
  "api/pyproject.toml": "[project]\nname = 'api'\n",
  "api/AGENTS.md": "# api 규칙\n",
  "api/src/app.py": "print('hi')\n",
  "ui/Main.xprj": "<Project/>",
  "ui/Base/Form.xfdl": "<FDL/>",
  "docs/index.html": "<html></html>",
  "node_modules/left-pad/package.json": "{}",
  "web/node_modules/react/package.json": "{}",
};

describe("서브 프로젝트 탐지", () => {
  let p: TempProject;
  let found: Subproject[];
  beforeAll(() => {
    p = tempProject(MIXED);
    found = detectSubprojects(new ProjectFs(p.root, { files: settings.files }), settings).subprojects;
  });
  afterAll(() => p.cleanup());

  it("마커 폴더마다 서브 프로젝트, 검증 명령은 그 폴더 기준으로 판정한다", () => {
    expect(found.map((sp) => [sp.path, sp.languages, sp.verifyCommands, sp.agentsMd])).toEqual([
      // 루트는 eslint 설정이 있어 린트도, web 은 없어 npm test 만
      ["", ["node"], ["npm test", "npx --no eslint ."], false],
      ["api", ["python"], ["pytest"], true],
      ["ui", ["nexacro"], [], false],
      ["web", ["node", "react"], ["npm test"], false],
    ]);
  });

  it("다른 서브 프로젝트 안의 index.html 만 있는 폴더(docs·public)는 잡지 않는다. node_modules 는 걷지 않는다", () => {
    const paths = found.map((sp) => sp.path);
    expect(paths).not.toContain("docs");
    expect(paths).not.toContain("web/public");
    expect(paths.some((x) => x.includes("node_modules"))).toBe(false);
  });

  it("루트에 마커가 없으면 index.html 만 있는 최상위 폴더는 html 서브 프로젝트다", () => {
    const q = tempProject({ "site/index.html": "<html></html>", "README.md": "x" });
    try {
      const sps = detectSubprojects(new ProjectFs(q.root, { files: settings.files }), settings).subprojects;
      expect(sps.map((sp) => [sp.path, sp.languages])).toEqual([["site", ["html"]]]);
    } finally {
      q.cleanup();
    }
  });

  it("React 프로필은 package.json 의존성에 react 가 있을 때만", () => {
    expect(detectLanguages(path.join(p.root, "web"), settings).names).toEqual(["node", "react"]);
    expect(detectLanguages(p.root, settings).names).toEqual(["node"]);
  });

  it("파일은 가장 가까운 서브 프로젝트에 속한다", () => {
    expect(ownerOf(found, "web/src/App.tsx")?.path).toBe("web");
    expect(ownerOf(found, "api/src/app.py")?.path).toBe("api");
    expect(ownerOf(found, "docs/index.html")?.path).toBe("");
    expect(ownerOf(found, "webby/x.ts")?.path).toBe("");
    expect(ownersOf(found, ["web/src/App.tsx", "web/a.ts", "api/src/app.py"]).map((sp) => sp.path)).toEqual(["api", "web"]);
    expect(subprojectAt(found, "web/src")).toBeUndefined();
  });

  it("깊이 상한보다 깊은 마커는 보지 않는다", () => {
    const deep = "a/b/c/d/e/f/g/package.json";
    const q = tempProject({ [deep]: "{}", "a/b/package.json": "{}" });
    try {
      const sps = detectSubprojects(new ProjectFs(q.root, { files: settings.files }), settings).subprojects;
      expect(sps.map((sp) => sp.path)).toEqual(["a/b"]);
    } finally {
      q.cleanup();
    }
  });
});

describe.runIf(windows)("run_command 의 cwd 와 검증 명령 판정", () => {
  let p: TempProject;
  let ctx: ToolContext;
  const parser = new PowerShellParser();
  beforeAll(() => {
    p = tempProject(MIXED);
    const fs = new ProjectFs(p.root, { files: settings.files });
    ctx = { fs, settings, subprojects: detectSubprojects(fs, settings).subprojects, commandParser: parser };
  });
  afterAll(() => p.cleanup());

  const grade = async (command: string, cwd?: string) =>
    runCommandTool.classify(cwd === undefined ? { command } : { command, cwd }, ctx);

  it("서브 프로젝트 폴더에서 그 서브 프로젝트의 검증 명령만 verify", async () => {
    expect((await grade("npm test", "web")).grade).toBe("verify");
    expect((await grade("npm test")).grade).toBe("verify");
    expect((await grade("pytest", "api")).grade).toBe("verify");
    expect((await grade("pytest", "./api/")).grade).toBe("verify");
  });

  it("다른 폴더의 npm test 는 verify 가 아니다", async () => {
    expect((await grade("npm test", "api")).grade).not.toBe("verify");
    expect((await grade("npm test", "web/src")).grade).not.toBe("verify");
    expect((await grade("npm test", "ui")).grade).not.toBe("verify");
    expect((await grade("pytest")).grade).not.toBe("verify");
    // 루트의 린트는 web 에 없다(web 에는 eslint 설정이 없다)
    expect((await grade("npx --no eslint .", "web")).grade).not.toBe("verify");
  });

  it("인자의 상대 경로는 cwd 기준으로 풀고, 밖으로 나가면 막는다", async () => {
    const read = await grade("Get-Content src/app.py", "api");
    expect(read).toMatchObject({ grade: "read", paths: ["api/src/app.py"] });
    expect((await grade("Get-Content ../web/src/App.tsx", "api")).paths).toEqual(["web/src/App.tsx"]);
    expect((await grade("Get-Content ../../x.txt", "api")).grade).toBe("exec");
  });

  it("프로젝트 밖·없는 폴더·파일을 cwd 로 주면 승인 대상이고 실행하지 않는다", async () => {
    expect((await grade("Get-ChildItem", "..")).grade).toBe("exec");
    expect((await grade("Get-ChildItem", "nope")).grade).toBe("exec");
    expect((await grade("Get-ChildItem", "api/pyproject.toml")).grade).toBe("exec");
    const ran = await runCommandTool.run({ command: "Get-ChildItem", cwd: ".." }, ctx);
    expect(ran.ok).toBe(false);
    expect(ran.output).toContain("밖");
  });

  it("cwd 폴더에서 실제로 실행한다", async () => {
    const ran = await runCommandTool.run({ command: "Get-ChildItem -Name", cwd: "api" }, ctx);
    expect(ran.ok).toBe(true);
    expect(ran.output).toContain("pyproject.toml");
  }, 30000);
});

describe("탐지 성능", () => {
  it("3,000파일 트리를 1초 안에 걷는다", () => {
    const base = mkdtempSync(path.join(tmpdir(), "codeagent-perf-"));
    try {
      for (let d = 0; d < 30; d++) {
        const dir = path.join(base, `pkg${d}`, "src");
        mkdirSync(dir, { recursive: true });
        if (d % 3 === 0) writeFileSync(path.join(base, `pkg${d}`, "package.json"), "{}");
        for (let f = 0; f < 100; f++) writeFileSync(path.join(dir, `f${f}.ts`), "");
      }
      const result = detectSubprojects(new ProjectFs(base, { files: settings.files }), settings);
      expect(result.files).toBe(3010);
      expect(result.subprojects).toHaveLength(10);
      expect(result.durationMs).toBeLessThan(1000);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  }, 60000);
});
