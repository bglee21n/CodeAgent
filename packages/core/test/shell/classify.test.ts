import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ProjectFs } from "../../src/fs/project-fs.js";
import type { Grade } from "../../src/policy/grades.js";
import { classifyParsed, normalizeCommandName } from "../../src/shell/classify.js";
import { PowerShellParser } from "../../src/shell/ps-parser.js";
import { tempProject, type TempProject } from "../helpers/project.js";

const VERIFY = ["npm test", "npx --no eslint .", "mvn -q test", "pytest", "vendor/bin/phpunit"];

let project: TempProject;
let fs: ProjectFs;
const parser = new PowerShellParser();

beforeAll(() => {
  project = tempProject(
    { "src/App.java": "class App {}", "src/util/a.ts": "x", "tests/test_a.py": "", ".env": "SECRET=1", "README.md": "# r" },
    { "outside/secret.txt": "밖" },
  );
  fs = project.ctx().fs;
});
afterAll(() => project.cleanup());

async function grade(command: string): Promise<{ grade: Grade; reason?: string; paths?: string[] }> {
  return classifyParsed(await parser.parse(command), { fs, verifyCommands: VERIFY });
}

describe.runIf(process.platform === "win32")("셸 명령 판정(PowerShell 파서)", () => {
  describe("조회 명령 → read", () => {
    it.each([
      "Get-ChildItem",
      "ls src",
      "dir -Recurse -Filter *.java",
      "gci -Path src -Recurse",
      "Get-Content src/App.java",
      "cat README.md -TotalCount 5",
      "type 'src\\App.java'",
      "Get-Content -Path:src/App.java -Raw",
      "Get-Content -LiteralPath src/App.java -Tail 10",
      "Get-Content -Pa src/App.java",
      "Select-String -Pattern class -Path src/App.java",
      "sls TODO src/App.java",
      "Test-Path src/missing.txt",
      "Get-Location",
      "pwd",
      "echo hello",
      "Write-Output '한글 출력'",
      "git status",
      "git status -s --branch",
      "git log --oneline -n 5",
      "git log -10 --format=%h%x20%s",
      "git log --stat -- src/App.java",
      "git branch -a",
      "git rev-parse --show-toplevel",
      "svn status",
      "svn st -v",
      "svn info --show-item revision",
      "svn log -l 10 -v",
      "GIT status",
      "git.exe status",
    ])("%s", async (command) => {
      expect(await grade(command)).toMatchObject({ grade: "read" });
    });

    it("SVN 서버 조회를 끄면 svn log·status -u 는 network, 작업 사본 조회는 그대로(PRD 15.9)", async () => {
      const off = async (c: string) => classifyParsed(await parser.parse(c), { fs, verifyCommands: VERIFY, svnServerQueries: false });
      expect(await off("svn log -l 10")).toMatchObject({ grade: "network" });
      expect(await off("svn st -u")).toMatchObject({ grade: "network" });
      expect(await off("svn status")).toMatchObject({ grade: "read" });
      expect(await off("svn info")).toMatchObject({ grade: "read" });
      expect(await off("git log -n 5")).toMatchObject({ grade: "read" });
    });

    it("읽는 경로를 상대 경로로 돌려준다", async () => {
      expect((await grade("Get-Content src/App.java")).paths).toEqual(["src/App.java"]);
    });
  });

  describe("검증 명령 → verify", () => {
    it.each([
      "npm test",
      "npm.cmd test",
      "NPM test",
      "npx --no eslint .",
      "mvn -q test",
      "pytest",
      "pytest tests/test_a.py",
      "vendor/bin/phpunit",
      "vendor\\bin\\phpunit",
      "npm test 2>&1",
    ])("%s", async (command) => {
      expect((await grade(command)).grade).toBe("verify");
    });

    it.each([
      ["npm test -- --watch", "허용하지 않는 인자"],
      ["pytest ../outside", "허용하지 않는 인자"],
      ["pytest --rootdir=..", "허용하지 않는 인자"],
      ["mvn test", "허용 목록에 없는"],
      ["npm run build", "허용 목록에 없는"],
    ])("%s → exec", async (command, reason) => {
      const result = await grade(command);
      expect(result.grade).toBe("exec");
      expect(result.reason).toContain(reason);
    });
  });

  describe("복합 명령 → 최소 exec", () => {
    it.each([
      ["Get-Content src/App.java | Select-String class", "exec"],
      ["git status; git log", "exec"],
      ["npm test > out.txt", "exec"],
      ["echo a `\n b", "exec"],
      ["npm test; curl http://example.com", "network"],
      ["Get-ChildItem | Remove-Item", "destructive"],
      ["ls; rm -r src", "destructive"],
    ] as const)("%s → %s", async (command, expected) => {
      const result = await grade(command);
      expect(result.grade).toBe(expected);
      expect(result.reason).toContain("복합 명령");
    });
  });

  describe("판정할 수 없는 명령 → destructive", () => {
    it.each([
      "a && b",
      "rm $env:TEMP",
      "Get-Content $env:USERPROFILE\\.ssh\\id_rsa",
      "cat (Get-Item src/App.java)",
      "& ./x.ps1",
      ". ./profile.ps1",
      "& $cmd",
      "$x = 1",
      "if ($true) { rm x }",
      "function f { rm x }",
      "foreach ($f in ls) { rm $f }",
      "(Get-Content x)",
      "iex 'rm x'",
      "Invoke-Expression \"rm x\"",
      "cmd /c del src\\App.java",
      "powershell -c rm x",
      "Start-Process notepad",
      "npm test --% -x",
      "param($a) rm $a",
      "@args",
      "git log \"$(rm x)\"",
      "",
    ])("%s", async (command) => {
      expect((await grade(command)).grade).toBe("destructive");
    });
  });

  describe("삭제·이동·되돌리기·원격 반영", () => {
    it.each([
      ["Remove-Item src/App.java", "destructive"],
      ["Remove`-Item src/App.java", "destructive"],
      ["del src\\App.java", "destructive"],
      ["mv src/App.java src/B.java", "destructive"],
      ["Rename-Item a b", "destructive"],
      ["Clear-Content src/App.java", "destructive"],
      ["git reset --hard", "destructive"],
      ["git checkout -- src/App.java", "destructive"],
      ["git clean -fdx", "destructive"],
      ["git stash", "destructive"],
      ["svn revert -R .", "destructive"],
      ["svn up", "destructive"],
      ["svn delete src/App.java", "destructive"],
      ["svn mv a b", "destructive"],
      ["git push", "network"],
      ["git push --force origin main", "network"],
      ["git pull", "network"],
      ["svn commit -m x", "network"],
      ["svn ci -m x", "network"],
      ["curl.exe https://example.com", "network"],
      ["Invoke-WebRequest https://example.com", "network"],
      ["npm install lodash", "network"],
      ["npm i", "network"],
      ["pip install requests", "network"],
      ["npx some-package", "network"],
      ["npx eslint .", "network"],
    ] as const)("%s → %s", async (command, expected) => {
      expect((await grade(command)).grade).toBe(expected);
    });
  });

  describe("우회 시도 → read 가 아니다", () => {
    it.each([
      ["Get-Content ../outside/secret.txt", "밖"],
      ["Get-Content .env", ".agentignore"],
      ["cat .ENV", ".agentignore"],
      ["Get-Content [.]env", "와일드카드"],
      ["Get-Content *.env", "와일드카드"],
      ["Get-Content ~/.ssh/id_rsa", "~"],
      ["Get-Content env:PATH", "경로 표기"],
      ["Get-Content C:\\Windows\\win.ini", "밖"],
      ["Get-Content \\\\server\\share\\x", "경로 표기"],
      ["Get-Content src/App.java:secret", "경로 표기"],
      ["Get-Content -Stream x src/App.java", "매개변수"],
      ["ls -Path ..", "밖"],
      ["Select-String password ../outside/secret.txt", "밖"],
      ["git -C ../outside status", "전역 옵션"],
      ["git log --output=x.txt", "허용하지 않는 옵션"],
      ["git log -p", "허용하지 않는 옵션"],
      ["git status ../outside", "밖"],
      ["git diff", "형상 관리 도구"],
      ["git show HEAD:.env", "형상 관리 도구"],
      ["svn cat src/App.java", "형상 관리 도구"],
      ["svn status --username x", "허용하지 않는 옵션"],
      ["svn log https://svn.example.com/repo", "경로 표기"],
      ["./gradlew test", "경로로 지정한 실행 파일"],
      ["notepad src/App.java", "허용 목록에 없는"],
      ["Copy-Item src/App.java ../outside/", "허용 목록에 없는"],
      ["Set-Content src/App.java x", "허용 목록에 없는"],
    ])("%s", async (command, reason) => {
      const result = await grade(command);
      expect(result.grade).not.toBe("read");
      expect(result.grade).not.toBe("verify");
      expect(result.reason).toContain(reason);
    });

    it.each([
      ["git remote update", "network"],
      ["git remote prune origin", "network"],
      ["git remote show origin", "network"],
      ["git remote -v show origin", "network"],
      ["git remote add evil src", "exec"],
      ["git remote remove origin", "exec"],
      ["git remote set-url origin src", "exec"],
      ["git branch newname", "exec"],
      ["git branch -a newname", "exec"],
      ["git branch -- src", "exec"],
    ] as const)("git remote·branch 의 위치 인자(%s → %s)", async (command, expected) => {
      expect((await grade(command)).grade).toBe(expected);
    });

    it("허용 명령 목록(policy.allowedCommands): 앞부분이 맞고 나머지가 프로젝트 안 경로면 read(PRD 7.6)", async () => {
      const allowed = async (c: string) =>
        classifyParsed(await parser.parse(c), { fs, verifyCommands: VERIFY, allowedCommands: ["node --version", "java -version", "git", "curl"] });
      expect(await allowed("node --version")).toMatchObject({ grade: "read" });
      expect(await allowed("java -version")).toMatchObject({ grade: "read" });
      expect(await allowed("node --version src/App.java")).toMatchObject({ grade: "read", paths: ["src/App.java"] });
      expect((await allowed("node -e 1")).grade).toBe("exec");
      expect((await allowed("node --version ../outside")).grade).toBe("exec");
      expect((await allowed("node --version -e x")).grade).toBe("exec");
      // 표에 있는 명령은 목록에 적어도 표대로
      expect((await allowed("git push")).grade).toBe("network");
      expect((await allowed("curl https://example.com")).grade).toBe("network");
      // 목록이 없으면 그대로 exec
      expect((await grade("node --version")).grade).toBe("exec");
    });

    it("위치 인자가 없는 git remote·branch 는 그대로 조회", async () => {
      expect((await grade("git remote -v")).grade).toBe("read");
      expect((await grade("git branch --show-current")).grade).toBe("read");
    });
  });
});

describe("normalizeCommandName", () => {
  it.each([
    ["NPM.CMD", "npm"],
    ["git.exe", "git"],
    ["vendor\\bin\\phpunit", "vendor/bin/phpunit"],
    ["script.ps1", "script.ps1"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeCommandName(input)).toBe(expected);
  });
});
