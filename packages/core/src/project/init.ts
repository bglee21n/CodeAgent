/**
 * AGENTS.md 초안 만들기(2단계 M13). 모델을 쓰지 않는다 — 언어별 템플릿 + 실제 파일에서 뽑은 명령이라
 * 같은 저장소에서 늘 같은 초안이 나온다.
 *
 * 템플릿은 사용자 범위 폴더(<설정 폴더>\templates\<언어>.md)에 두면 기본 대신 쓴다. 자리표시는 {{이름}} 뿐이다
 * (title·folder·languages·commands·protected·bans·references·subprojects).
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import picomatch from "picomatch";
import type { Settings } from "../config/schema.js";
import type { ProjectFs } from "../fs/project-fs.js";
import { AGENTS_MD } from "./agents-md.js";
import type { Subproject } from "./subprojects.js";

/** 한 폴더에 여러 언어가 잡히면 이 순서로 앞의 것을 템플릿으로 쓴다(react 는 node 보다 구체적) */
export const TEMPLATE_ORDER = ["react", "node", "java-maven", "java-gradle", "php", "python", "nexacro", "html"] as const;

/** 루트에 언어가 없을 때 쓰는 템플릿 이름 */
export const ROOT_TEMPLATE = "root";

export const DEFAULT_TEMPLATE = `# {{title}} 작업 규칙

> \`codeagent init\` 이 만든 초안이다. 팀 규칙에 맞게 고쳐 쓴다. AGENTS.md 는 보호 파일이라 에이전트가 고치려면 승인을 받는다.

- 폴더: {{folder}}
- 언어: {{languages}}

## 빌드·테스트·린트

{{commands}}

## 코딩 규칙

- (팀의 코딩 규칙을 적는다)

## 수정 금지

{{protected}}

## 금지 명령

{{bans}}

## 참조 문서

{{references}}

{{subprojects}}
`;

interface LanguageHints {
  /** 생성물 폴더(있을 때만 수정 금지에 넣는다) */
  generated: string[];
  /** 금지 명령(원격 반영 공통 항목 뒤에) */
  bans: string[];
}

const HINTS: Readonly<Record<string, LanguageHints>> = {
  node: { generated: ["dist", "build", "coverage"], bans: ["`npm publish` — 패키지 배포"] },
  react: { generated: ["dist", "build", "coverage"], bans: ["`npm publish` — 패키지 배포"] },
  "java-maven": { generated: ["target"], bans: ["`mvn deploy` — 저장소 배포"] },
  "java-gradle": { generated: ["build", ".gradle"], bans: ["`gradle publish` — 저장소 배포"] },
  php: { generated: ["vendor"], bans: ["`composer update` — composer.lock 을 바꾼다(의존성 변경은 사용자가 한다)"] },
  python: { generated: ["build", "dist", ".venv"], bans: ["`twine upload` — 패키지 배포"] },
  nexacro: { generated: [], bans: [] },
  html: { generated: [], bans: [] },
};

const COMMON_BANS = ["원격 반영(`git push`, `svn commit`) — 사용자가 직접 한다"];

const REFERENCE_FILES = /^(readme|contributing|changelog|architecture)(\.[a-z]+)?$/i;

export interface ExtractedCommand {
  command: string;
  /** 어디서 뽑았는지(원문 일부) */
  note?: string;
}

export interface AgentsMdDraft {
  /** 폴더(프로젝트 기준 상대 경로, 루트는 "") */
  dir: string;
  /** 만들 파일(상대 경로) */
  file: string;
  /** 쓴 템플릿 이름 */
  template: string;
  /** 사용자 템플릿 파일(있으면) */
  templateFile?: string;
  commands: ExtractedCommand[];
  content: string;
}

const listDir = (dir: string): string[] => {
  try {
    return readdirSync(dir).sort();
  } catch {
    return [];
  }
};

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const readText = (p: string): string | undefined => {
  try {
    return readFileSync(p, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return undefined;
  }
};

const readJson = (p: string): Record<string, unknown> | undefined => {
  const text = readText(p);
  if (text === undefined) return undefined;
  try {
    const v = JSON.parse(text) as unknown;
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

/** package.json·composer.json 의 scripts(파일에 적힌 순서) */
function scriptsOf(file: string): [string, string][] {
  const scripts = readJson(file)?.["scripts"];
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return [];
  return Object.entries(scripts as Record<string, unknown>).flatMap(([k, v]) =>
    typeof v === "string" ? [[k, v] as [string, string]] : Array.isArray(v) ? [[k, v.join(" && ")] as [string, string]] : [],
  );
}

function nodeCommands(dir: string): ExtractedCommand[] {
  return scriptsOf(path.join(dir, "package.json")).map(([name, value]) => ({
    command: name === "test" ? "npm test" : name === "start" ? "npm start" : `npm run ${name}`,
    note: value,
  }));
}

function phpCommands(dir: string): ExtractedCommand[] {
  const out: ExtractedCommand[] = scriptsOf(path.join(dir, "composer.json")).map(([name, value]) => ({
    command: name === "test" ? "composer test" : `composer run ${name}`,
    note: value,
  }));
  if (existsSync(path.join(dir, "phpunit.xml")) || existsSync(path.join(dir, "phpunit.xml.dist"))) {
    out.push({ command: "vendor/bin/phpunit", note: "phpunit.xml" });
  }
  return out;
}

function pythonCommands(dir: string): ExtractedCommand[] {
  const pyproject = readText(path.join(dir, "pyproject.toml")) ?? "";
  const has = (section: string): boolean => new RegExp(`^\\[tool\\.${section}[\\].]`, "m").test(pyproject);
  const out: ExtractedCommand[] = [];
  if (has("pytest") || existsSync(path.join(dir, "pytest.ini")) || existsSync(path.join(dir, "conftest.py"))) {
    out.push({ command: "pytest", note: has("pytest") ? "pyproject.toml [tool.pytest.ini_options]" : "pytest 설정 파일" });
  }
  if (has("ruff") || existsSync(path.join(dir, "ruff.toml")) || existsSync(path.join(dir, ".ruff.toml"))) {
    out.push({ command: "ruff check .", note: has("ruff") ? "pyproject.toml [tool.ruff]" : "ruff.toml" });
  }
  if (has("mypy")) out.push({ command: "mypy .", note: "pyproject.toml [tool.mypy]" });
  if (has("black")) out.push({ command: "black --check .", note: "pyproject.toml [tool.black]" });
  return out;
}

const MAVEN_PLUGIN_COMMANDS: Readonly<Record<string, string>> = {
  "maven-checkstyle-plugin": "mvn checkstyle:check",
  "spotbugs-maven-plugin": "mvn spotbugs:check",
  "maven-pmd-plugin": "mvn pmd:check",
  "jacoco-maven-plugin": "mvn jacoco:report",
  "spring-boot-maven-plugin": "mvn spring-boot:run",
};

/** pom.xml 의 <plugins> 안 플러그인 artifactId(적힌 순서, 중복 없이) */
export function mavenPlugins(pom: string): string[] {
  const out: string[] = [];
  const noComments = pom.replace(/<!--[\s\S]*?-->/g, "");
  for (const block of noComments.match(/<plugins>[\s\S]*?<\/plugins>/g) ?? []) {
    for (const plugin of block.match(/<plugin>[\s\S]*?<\/plugin>/g) ?? []) {
      const id = /<artifactId>\s*([\w.-]+)\s*<\/artifactId>/.exec(plugin)?.[1];
      if (id !== undefined && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

function mavenCommands(dir: string): ExtractedCommand[] {
  const pom = readText(path.join(dir, "pom.xml")) ?? "";
  const plugins = mavenPlugins(pom);
  const mvn = existsSync(path.join(dir, "mvnw.cmd")) ? ".\\mvnw.cmd" : "mvn";
  const out: ExtractedCommand[] = [
    { command: `${mvn} -q test` },
    { command: `${mvn} package` },
  ];
  for (const p of plugins) {
    const cmd = MAVEN_PLUGIN_COMMANDS[p];
    if (cmd !== undefined) out.push({ command: cmd.replace(/^mvn/, mvn), note: p });
  }
  if (plugins.length > 0) out.push({ command: "", note: `플러그인: ${plugins.join(", ")}` });
  return out;
}

const GRADLE_PLUGIN_TASKS: Readonly<Record<string, string>> = {
  checkstyle: "checkstyleMain",
  "com.diffplug.spotless": "spotlessCheck",
  jacoco: "jacocoTestReport",
  pmd: "pmdMain",
};

/** build.gradle(.kts) 의 플러그인 id 와 직접 정의한 태스크 */
export function gradleInfo(script: string): { plugins: string[]; tasks: string[] } {
  const text = script.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
  const plugins: string[] = [];
  const tasks: string[] = [];
  const push = (list: string[], v: string | undefined): void => {
    if (v !== undefined && !list.includes(v)) list.push(v);
  };
  const pluginsBlock = /plugins\s*\{([\s\S]*?)\}/.exec(text)?.[1] ?? "";
  for (const m of pluginsBlock.matchAll(/\bid\s*\(?\s*["']([\w.-]+)["']/g)) push(plugins, m[1]);
  for (const m of pluginsBlock.matchAll(/^\s*([a-z][\w-]*)\s*$/gm)) push(plugins, m[1]);
  for (const m of text.matchAll(/apply\s+plugin\s*:\s*["']([\w.-]+)["']/g)) push(plugins, m[1]);
  for (const m of text.matchAll(/tasks\.(?:register|create)\s*(?:<[^>]*>)?\s*\(\s*["'](\w+)["']/g)) push(tasks, m[1]);
  for (const m of text.matchAll(/^\s*task(?:\s+|\s*\(\s*)["']?(\w+)/gm)) push(tasks, m[1]);
  return { plugins, tasks };
}

function gradleCommands(dir: string): ExtractedCommand[] {
  const file = ["build.gradle.kts", "build.gradle"].find((f) => existsSync(path.join(dir, f)));
  const info = gradleInfo(file === undefined ? "" : (readText(path.join(dir, file)) ?? ""));
  const gradle = existsSync(path.join(dir, "gradlew.bat")) ? ".\\gradlew.bat" : "gradle";
  const out: ExtractedCommand[] = [{ command: `${gradle} test` }, { command: `${gradle} build` }];
  for (const p of info.plugins) {
    const task = GRADLE_PLUGIN_TASKS[p];
    if (task !== undefined) out.push({ command: `${gradle} ${task}`, note: `플러그인 ${p}` });
  }
  for (const t of info.tasks) out.push({ command: `${gradle} ${t}`, note: `${file ?? "build.gradle"} 의 태스크` });
  if (info.plugins.length > 0) out.push({ command: "", note: `플러그인: ${info.plugins.join(", ")}` });
  return out;
}

function nexacroCommands(dir: string): ExtractedCommand[] {
  const projects = listDir(dir).filter((f) => f.toLowerCase().endsWith(".xprj"));
  return projects.map((f) => ({ command: "", note: `프로젝트 파일: \`${f}\`` }));
}

/** 폴더의 언어들에서 명령을 뽑는다(언어 순서대로, 같은 명령은 한 번) */
export function extractCommands(dir: string, languages: readonly string[]): ExtractedCommand[] {
  const out: ExtractedCommand[] = [];
  const seen = new Set<string>();
  for (const language of languages) {
    const found =
      language === "node" || language === "react"
        ? nodeCommands(dir)
        : language === "python"
          ? pythonCommands(dir)
          : language === "java-maven"
            ? mavenCommands(dir)
            : language === "java-gradle"
              ? gradleCommands(dir)
              : language === "php"
                ? phpCommands(dir)
                : language === "nexacro"
                  ? nexacroCommands(dir)
                  : [];
    for (const c of found) {
      const key = c.command === "" ? `note:${c.note ?? ""}` : c.command;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
  }
  return out;
}

function fallbackCommand(languages: readonly string[]): string {
  if (languages.includes("nexacro")) return "- (명령줄 빌드·테스트를 찾지 못했다 — Nexacro Studio 의 생성 절차를 적는다)";
  if (languages.length === 0 || languages.every((l) => l === "html")) return "- (빌드 단계가 없다)";
  return "- (테스트·린트 설정을 찾지 못했다 — 쓰는 명령을 적는다)";
}

function renderCommands(commands: readonly ExtractedCommand[], languages: readonly string[]): string {
  // 명령 없이 참고 줄(플러그인·프로젝트 파일)만 있으면 "찾지 못했다"를 앞에 둔다
  const head = commands.every((c) => c.command === "") ? [fallbackCommand(languages)] : [];
  return [...head, ...commands.map(renderCommand)].join("\n");
}

function renderCommand(c: ExtractedCommand): string {
  if (c.command === "") return `- ${c.note ?? ""}`;
  return c.note === undefined ? `- \`${c.command}\`` : `- \`${c.command}\` — \`${c.note}\``;
}

function renderProtected(dir: string, languages: readonly string[], settings: Settings): string {
  const entries = listDir(dir);
  const files = new Set<string>();
  const generated = new Set<string>();
  const nocase = process.platform === "win32";
  for (const language of languages) {
    for (const pattern of settings.languages[language]?.protectedFiles ?? []) {
      if (pattern.includes("/")) continue;
      const match = picomatch(pattern, { nocase, dot: true });
      for (const e of entries) if (match(e) && !isDir(path.join(dir, e))) files.add(e);
    }
    for (const g of HINTS[language]?.generated ?? []) if (isDir(path.join(dir, g))) generated.add(g);
  }
  const lines = [
    ...[...files].sort().map((f) => `- \`${f}\` — 빌드·테스트 설정(에이전트 보호 파일)`),
    ...[...generated].sort().map((g) => `- \`${g}/**\` — 생성물`),
  ];
  return lines.length === 0 ? "- (없음)" : lines.join("\n");
}

function renderBans(languages: readonly string[]): string {
  const bans = [...COMMON_BANS];
  for (const l of languages) for (const b of HINTS[l]?.bans ?? []) if (!bans.includes(b)) bans.push(b);
  return bans.map((b) => `- ${b}`).join("\n");
}

function renderReferences(dir: string): string {
  const entries = listDir(dir);
  const refs = entries.filter((e) => REFERENCE_FILES.test(e) && !isDir(path.join(dir, e))).map((e) => `- \`${e}\``);
  if (isDir(path.join(dir, "docs"))) refs.push("- `docs/`");
  return refs.length === 0 ? "- (없음)" : refs.join("\n");
}

function renderSubprojects(subprojects: readonly Subproject[]): string {
  const others = subprojects.filter((sp) => sp.path !== "");
  if (others.length === 0) return "";
  return [
    "## 서브 프로젝트",
    "",
    "각 폴더의 AGENTS.md 가 그 폴더의 규칙이다. 충돌하면 가까운 폴더의 규칙을 따른다.",
    "",
    "| 폴더 | 언어 | 검증 명령 |",
    "| --- | --- | --- |",
    ...others.map((sp) => `| ${sp.path} | ${sp.languages.join(", ")} | ${sp.verifyCommands.join(" / ") || "(없음)"} |`),
  ].join("\n");
}

/** {{이름}} 만 바꾼다(모르는 이름은 그대로 둔다). 빈 줄은 두 줄까지만 */
export function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  const filled = template.replace(/\{\{(\w+)\}\}/g, (all, key: string) => (Object.hasOwn(values, key) ? (values[key] ?? "") : all));
  return `${filled.replace(/\r\n/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim()}\n`;
}

export interface DraftOptions {
  /** 사용자 템플릿 폴더(<설정 폴더>\templates) */
  templatesDir?: string;
  /** 루트 제목(기본: 프로젝트 폴더 이름) */
  rootTitle?: string;
}

/** AGENTS.md 가 없는 루트와 서브 프로젝트의 초안(경로 순서) */
export function draftAgentsMd(fs: ProjectFs, settings: Settings, subprojects: readonly Subproject[], options: DraftOptions = {}): AgentsMdDraft[] {
  const dirs: { dir: string; languages: string[] }[] = [];
  const root = subprojects.find((sp) => sp.path === "");
  dirs.push({ dir: "", languages: root?.languages ?? [] });
  for (const sp of subprojects) if (sp.path !== "") dirs.push({ dir: sp.path, languages: sp.languages });

  const drafts: AgentsMdDraft[] = [];
  for (const { dir, languages } of dirs) {
    const abs = dir === "" ? fs.root : path.join(fs.root, ...dir.split("/"));
    if (existsSync(path.join(abs, AGENTS_MD))) continue;
    const ordered = [...languages].sort((a, b) => order(a) - order(b));
    const template = ordered[0] ?? ROOT_TEMPLATE;
    const userFile = options.templatesDir === undefined ? undefined : path.join(options.templatesDir, `${template}.md`);
    const userTemplate = userFile === undefined ? undefined : readText(userFile);
    const commands = extractCommands(abs, ordered);
    const content = renderTemplate(userTemplate ?? DEFAULT_TEMPLATE, {
      title: dir === "" ? (options.rootTitle ?? path.basename(fs.root)) : dir,
      folder: dir === "" ? "." : dir,
      languages: ordered.length === 0 ? "(감지 안 됨)" : ordered.join(", "),
      commands: renderCommands(commands, ordered),
      protected: renderProtected(abs, ordered, settings),
      bans: renderBans(ordered),
      references: renderReferences(abs),
      subprojects: dir === "" ? renderSubprojects(subprojects) : "",
    });
    drafts.push({
      dir,
      file: dir === "" ? AGENTS_MD : `${dir}/${AGENTS_MD}`,
      template,
      ...(userTemplate === undefined || userFile === undefined ? {} : { templateFile: userFile }),
      commands,
      content,
    });
  }
  return drafts;
}

function order(language: string): number {
  const i = (TEMPLATE_ORDER as readonly string[]).indexOf(language);
  return i < 0 ? TEMPLATE_ORDER.length : i;
}
