import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ProjectFs } from "../../src/fs/project-fs.js";
import { draftAgentsMd, gradleInfo, mavenPlugins, renderTemplate, type AgentsMdDraft } from "../../src/project/init.js";
import { detectSubprojects } from "../../src/project/subprojects.js";
import { settings, tempProject, type TempProject } from "../helpers/project.js";

const REACT_SCRIPTS = { dev: "vite", build: "tsc -b && vite build", test: "vitest run", lint: "eslint ." };
const POM = `<project>
  <build>
    <plugins>
      <plugin><groupId>org.apache.maven.plugins</groupId><artifactId>maven-surefire-plugin</artifactId></plugin>
      <!-- <plugin><artifactId>maven-pmd-plugin</artifactId></plugin> -->
      <plugin>
        <artifactId>maven-checkstyle-plugin</artifactId>
        <dependencies><dependency><artifactId>checkstyle</artifactId></dependency></dependencies>
      </plugin>
      <plugin><groupId>org.jacoco</groupId><artifactId>jacoco-maven-plugin</artifactId></plugin>
    </plugins>
  </build>
</project>
`;
const GRADLE = `plugins {
    id 'java'
    id("checkstyle")
    id 'com.diffplug.spotless' version '6.25.0'
}
// task commented
tasks.register('integrationTest', Test) {
}
task hello {
}
`;

/** 언어 8종 픽스처(루트에는 마커가 없다) */
const FIXTURE = {
  "README.md": "# 저장소",
  "web/package.json": JSON.stringify({ name: "web", scripts: REACT_SCRIPTS, dependencies: { react: "^19.0.0" } }),
  "web/vite.config.ts": "export default {};",
  "web/tsconfig.json": "{}",
  "web/dist/index.js": "",
  "web/README.md": "웹",
  "srv/package.json": JSON.stringify({ name: "srv", scripts: { start: "node index.js", test: "node --test" } }),
  "srv/.npmrc": "registry=http://npm.local/",
  "mvn/pom.xml": POM,
  "mvn/target/x.class": "",
  "gr/build.gradle": GRADLE,
  "gr/gradlew.bat": "@echo off",
  "php/composer.json": JSON.stringify({ name: "a/b", scripts: { test: "phpunit", cs: ["phpcs", "phpstan"] } }),
  "php/phpunit.xml": "<phpunit/>",
  "php/vendor/autoload.php": "",
  "py/pyproject.toml": "[project]\nname = 'py'\n\n[tool.pytest.ini_options]\naddopts = '-q'\n\n[tool.ruff]\nline-length = 100\n\n[tool.mypy]\nstrict = true\n",
  "py/conftest.py": "",
  "py/docs/guide.md": "",
  "nx/App.xprj": "<Project/>",
  "site/index.html": "<html></html>",
};

describe("AGENTS.md 초안(언어 8종)", () => {
  let p: TempProject;
  let drafts: AgentsMdDraft[];
  const byDir = (dir: string): AgentsMdDraft => {
    const d = drafts.find((x) => x.dir === dir);
    if (d === undefined) throw new Error(`초안 없음: ${dir}`);
    return d;
  };
  beforeAll(() => {
    p = tempProject(FIXTURE);
    const fs = new ProjectFs(p.root, { files: settings.files });
    drafts = draftAgentsMd(fs, settings, detectSubprojects(fs, settings).subprojects, { rootTitle: "샘플" });
  });
  afterAll(() => p.cleanup());

  it("루트와 서브 프로젝트마다 하나, 언어별 템플릿", () => {
    expect(drafts.map((d) => [d.file, d.template])).toEqual([
      ["AGENTS.md", "root"],
      ["gr/AGENTS.md", "java-gradle"],
      ["mvn/AGENTS.md", "java-maven"],
      ["nx/AGENTS.md", "nexacro"],
      ["php/AGENTS.md", "php"],
      ["py/AGENTS.md", "python"],
      ["site/AGENTS.md", "html"],
      ["srv/AGENTS.md", "node"],
      ["web/AGENTS.md", "react"],
    ]);
  });

  it.each(["", "gr", "mvn", "nx", "php", "py", "site", "srv", "web"])("스냅숏: %s", async (dir) => {
    await expect(byDir(dir).content).toMatchFileSnapshot(`__snapshots__/agents-md/${dir === "" ? "root" : dir}.md`);
  });

  it("뽑은 명령이 실제 파일 내용과 같다", () => {
    const commands = (dir: string): string[] => byDir(dir).commands.filter((c) => c.command !== "").map((c) => c.command);
    expect(commands("web")).toEqual(["npm run dev", "npm run build", "npm test", "npm run lint"]);
    expect(byDir("web").commands.map((c) => c.note)).toEqual(Object.values(REACT_SCRIPTS));
    expect(commands("srv")).toEqual(["npm start", "npm test"]);
    expect(commands("php")).toEqual(["composer test", "composer run cs", "vendor/bin/phpunit"]);
    expect(byDir("php").commands[1]?.note).toBe("phpcs && phpstan");
    expect(commands("py")).toEqual(["pytest", "ruff check .", "mypy ."]);
    expect(commands("mvn")).toEqual(["mvn -q test", "mvn package", "mvn checkstyle:check", "mvn jacoco:report"]);
    expect(commands("gr")).toEqual([
      ".\\gradlew.bat test",
      ".\\gradlew.bat build",
      ".\\gradlew.bat checkstyleMain",
      ".\\gradlew.bat spotlessCheck",
      ".\\gradlew.bat integrationTest",
      ".\\gradlew.bat hello",
    ]);
    expect(commands("nx")).toEqual([]);
    expect(byDir("nx").content).toContain("- 프로젝트 파일: `App.xprj`");
  });

  it("pom.xml 의 주석 속 플러그인과 의존성 artifactId 는 플러그인이 아니다", () => {
    expect(mavenPlugins(POM)).toEqual(["maven-surefire-plugin", "maven-checkstyle-plugin", "jacoco-maven-plugin"]);
    expect(gradleInfo(GRADLE)).toEqual({ plugins: ["java", "checkstyle", "com.diffplug.spotless"], tasks: ["integrationTest", "hello"] });
  });

  it("있는 보호 파일·생성물 폴더만 수정 금지에 넣는다", () => {
    const web = byDir("web").content;
    expect(web).toContain("- `package.json` — 빌드·테스트 설정(에이전트 보호 파일)");
    expect(web).toContain("- `vite.config.ts` —");
    expect(web).toContain("- `tsconfig.json` —");
    expect(web).toContain("- `dist/**` — 생성물");
    expect(web).not.toContain("coverage/**");
    expect(byDir("mvn").content).toContain("- `target/**` — 생성물");
    expect(byDir("site").content).toContain("## 수정 금지\n\n- (없음)");
  });

  it("루트 초안에는 서브 프로젝트 표가 있다", () => {
    const root = byDir("").content;
    expect(root.startsWith("# 샘플 작업 규칙")).toBe(true);
    expect(root).toContain("| web | node, react | npm test |");
    expect(root).toContain("- `README.md`");
  });

  it("같은 저장소에서 늘 같은 초안, 이미 있는 AGENTS.md 는 건너뛴다", () => {
    const fs = new ProjectFs(p.root, { files: settings.files });
    const again = draftAgentsMd(fs, settings, detectSubprojects(fs, settings).subprojects, { rootTitle: "샘플" });
    expect(again).toEqual(drafts);
    writeFileSync(path.join(p.root, "web", "AGENTS.md"), "# 있음");
    try {
      const fewer = draftAgentsMd(fs, settings, detectSubprojects(fs, settings).subprojects, { rootTitle: "샘플" });
      expect(fewer.map((d) => d.dir)).not.toContain("web");
      expect(fewer).toHaveLength(drafts.length - 1);
    } finally {
      rmSync(path.join(p.root, "web", "AGENTS.md"));
    }
  });
});

describe("사용자 템플릿", () => {
  it("<설정 폴더>/templates/<언어>.md 가 있으면 그것을 쓰고, 모르는 자리표시는 그대로 둔다", () => {
    const p = tempProject({ "package.json": JSON.stringify({ scripts: { test: "jest" } }) });
    const templates = mkdtempSync(path.join(tmpdir(), "codeagent-tpl-"));
    try {
      mkdirSync(templates, { recursive: true });
      writeFileSync(path.join(templates, "node.md"), "# {{title}}\n\n{{commands}}\n\n{{모름}} {{unknown}}\n");
      const fs = new ProjectFs(p.root, { files: settings.files });
      const [draft] = draftAgentsMd(fs, settings, detectSubprojects(fs, settings).subprojects, { templatesDir: templates, rootTitle: "t" });
      expect(draft?.templateFile).toBe(path.join(templates, "node.md"));
      expect(draft?.content).toBe("# t\n\n- `npm test` — `jest`\n\n{{모름}} {{unknown}}\n");
    } finally {
      p.cleanup();
      rmSync(templates, { recursive: true, force: true });
    }
  });

  it("renderTemplate 은 빈 줄을 두 줄까지로 줄이고 줄 끝 공백을 지운다", () => {
    expect(renderTemplate("a  \n\n\n\n{{x}}\n\n\n", { x: "b" })).toBe("a\n\nb\n");
  });
});
