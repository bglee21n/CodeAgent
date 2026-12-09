import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import { buildNexacroIndex, loadNexacroCatalog, loadNexacroIndex, nexacroIndexStaleness, saveNexacroIndex } from "../../src/nexacro/index-store.js";
import { lintXfdl } from "../../src/nexacro/lint.js";
import { BUILTIN_PATTERNS, listPatterns, preparePattern, readPattern } from "../../src/nexacro/patterns.js";
import { evaluateRetrieval, runRetrievalEval } from "../../src/nexacro/retrieval-eval.js";
import { buildIndex, chunkDoc, chunkExample, CHUNK_CHARS, expandQuery, extractCatalog, htmlToText, search, tokenize } from "../../src/nexacro/search.js";
import { projectContext } from "../../src/agent/prompt.js";
import { nexacroPatternTool, nexacroReference, REFERENCE_LIMIT, searchNexacroDocsTool, wantsNexacroReference } from "../../src/tools/nexacro-tools.js";
import { settings, tempProject, type TempProject } from "../helpers/project.js";
import { ScriptedProvider, answer } from "../helpers/scripted.js";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const retrievalSet = path.join(repoRoot, "eval", "retrieval", "nexacro.json");

describe("토큰화", () => {
  it("영문 식별자는 소문자와 camelCase 조각, 한글은 음절 2-gram", () => {
    expect(tokenize("Dataset.addColumn")).toEqual(["dataset", "addcolumn", "add", "column"]);
    expect(tokenize("set_enableevent")).toEqual(["set_enableevent", "set", "enableevent"]);
    expect(tokenize("행 추가하기")).toEqual(["행", "추가", "가하", "하기"]);
    expect(tokenize("a 1 XMLHttpRequest")).toEqual(["1", "xmlhttprequest", "xml", "http", "request"]);
  });

  it("질의 별칭은 고정 표로 영문 이름을 덧붙인다", () => {
    expect(expandQuery("콤보 선택 바뀜")).toBe("콤보 선택 바뀜 combo");
    expect(expandQuery("Dataset 열")).toBe("Dataset 열");
  });
});

describe("조각내기", () => {
  it("문서는 제목 단위, 상위 제목을 붙이고 줄 번호를 남긴다", () => {
    const chunks = chunkDoc("d/Dataset.md", "# Dataset\n설명\n\n## 메서드\n\n### addColumn\n열을 더한다\n### addRow\n행을 더한다\n");
    expect(chunks.map((c) => [c.title, c.line])).toEqual([
      ["Dataset", 1],
      ["Dataset > 메서드 > addColumn", 6],
      ["Dataset > 메서드 > addRow", 8],
    ]);
    expect(chunks[1]?.text).toContain("열을 더한다");
    expect(chunkDoc("d/memo.txt", "제목 없음\n본문")).toMatchObject([{ title: "memo", line: 1 }]);
  });

  it("긴 절은 상한 이하로 나눈다", () => {
    const long = Array.from({ length: 200 }, (_, i) => `줄 ${i} ${"가".repeat(30)}`).join("\n");
    const chunks = chunkDoc("d/a.md", `# 긴 절\n${long}`);
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.every((c) => c.text.length <= CHUNK_CHARS + 200)).toBe(true);
    expect(chunks[1]?.title).toBe("긴 절 (2)");
  });

  it("HTML 은 스크립트를 버리고 제목을 #, 엔티티를 글자로", () => {
    const text = htmlToText("<html><script>bad()</script><h2>show&amp;Modal</h2><p>a&lt;b&#44;c</p><li>x</li></html>");
    expect(text).not.toContain("bad");
    expect(text).toContain("## show&Modal");
    expect(text).toContain("a<b,c");
    expect(text).toContain("- x");
  });

  it("예제 xfdl 은 폼 구성 + 함수마다, xjs 는 함수마다", () => {
    const xfdl = '<FDL><Form id="F">\n<Layouts/>\n<Script type="xscript5.1"><![CDATA[\nthis.a = function() {\n};\n\nthis.b = function() {\n};\n]]></Script></Form></FDL>';
    expect(chunkExample("ex/F.xfdl", xfdl).map((c) => [c.title, c.line])).toEqual([
      ["F.xfdl 폼 구성", 1],
      ["F.xfdl a", 4],
      ["F.xfdl b", 7],
    ]);
    expect(chunkExample("ex/c.xjs", "// 머리\nfunction gfn_x() {}\n").map((c) => c.title)).toEqual(["c.xjs 스크립트", "c.xjs gfn_x"]);
  });
});

describe("BM25", () => {
  const index = buildIndex([
    ...chunkDoc("d/Dataset.md", "# Dataset\n## addColumn\n열을 더한다. addColumn(id, type, size)\n## addRow\n행을 더한다\n"),
    ...chunkDoc("d/Grid.md", "# Grid\n## binddataset\n바인딩할 Dataset\n"),
    ...chunkExample("ex/c.xjs", "function gfn_addRow() { ds.addRow(); }\n"),
  ]);

  it("API 이름이 맞는 조각이 먼저, kind 로 거른다", () => {
    expect(search(index, "addColumn 열 추가")[0]?.chunk.title).toBe("Dataset > addColumn");
    expect(search(index, "addRow", { kind: "example" }).map((h) => h.chunk.source)).toEqual(["ex/c.xjs"]);
    expect(search(index, "없는낱말zzz")).toEqual([]);
    expect(search(buildIndex([]), "x")).toEqual([]);
  });
});

describe("컴포넌트·속성 목록", () => {
  it("컴포넌트 제목 아래 속성·이벤트 절에서 목록·표·하위 제목을 뽑는다", () => {
    const catalog = extractCatalog([
      {
        source: "Button.md",
        text: "# Button 컴포넌트\n## 속성\n- `text` 글\n| enable | 누를 수 있음 |\n## 메서드\n- setFocus\n## 이벤트\n### onclick\n",
      },
      { source: "개요.md", text: "# Overview\n## 속성\n" },
    ]);
    expect([...(catalog.get("Button") ?? [])].sort()).toEqual(["enable", "id", "onclick", "text"]);
    expect(catalog.has("Overview")).toBe(false);
  });

  it("목록이 있으면 린트 규칙 6(모르는 속성 경고)이 돈다", () => {
    const catalog = new Map([["Button", new Set(["id", "text", "onclick"])]]);
    const xfdl = '<FDL version="2.1"><Form id="F"><Layouts><Layout><Button id="b" text="x" colr="red"/></Layout></Layouts></Form></FDL>';
    const result = lintXfdl(xfdl, { catalog });
    expect(result.diagnostics.some((d) => d.severity === "warning" && d.message.includes("colr"))).toBe(true);
    expect(result.diagnostics.every((d) => d.severity === "warning")).toBe(true);
  });
});

describe("색인 저장·낡음", () => {
  let base: string;
  beforeAll(() => {
    base = mkdtempSync(path.join(tmpdir(), "codeagent-nx-"));
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  it("데이터 폴더에 색인·목록을 쓰고, 문서가 바뀌면 낡았다고 알린다", () => {
    const docs = path.join(base, "docs");
    const data = path.join(base, "data");
    const project = tempProject({ "a.md": "# Button\n## 속성\n- text\n- enable\n" });
    try {
      const built = buildNexacroIndex({ docs: [project.root] });
      expect(built.catalog.get("Button")?.has("text")).toBe(true);
      saveNexacroIndex(data, built);
      expect(readdirSync(path.join(data, "nexacro")).sort()).toEqual(["catalog.json", "index.json"]);
      const loaded = loadNexacroIndex(data);
      expect(loaded?.index.chunks.length).toBe(built.file.index.chunks.length);
      expect(loadNexacroCatalog(data)?.get("Button")?.has("enable")).toBe(true);
      // 원문 파일을 복사하지 않는다
      expect(existsSync(path.join(data, "nexacro", "a.md"))).toBe(false);
      expect(nexacroIndexStaleness(loaded!)).toBeUndefined();
      writeFileSync(project.file("a.md"), "# Button\n## 속성\n- text\n");
      writeFileSync(project.file("b.md"), "# 새 문서\n");
      expect(nexacroIndexStaleness(loaded!)).toMatch(/바뀜 1 · 추가 1 · 삭제 0/);
    } finally {
      project.cleanup();
    }
    expect(() => buildNexacroIndex({ docs: [docs] })).toThrow(/폴더가 아닙니다/);
    expect(loadNexacroIndex(path.join(base, "none"))).toBeUndefined();
  });
});

describe("검색 평가 세트", () => {
  it("합성 문서로 상위 5 적중률이 기준(80%) 이상 — 별칭 없이도", () => {
    expect(runRetrievalEval(retrievalSet).recall).toBeGreaterThanOrEqual(0.9);
    expect(runRetrievalEval(retrievalSet, { aliases: false }).recall).toBeGreaterThanOrEqual(0.8);
  });

  it("기대 조각 여럿 중 하나라도 들면 맞힌 것", () => {
    const index = buildIndex(chunkDoc("d/A.md", "# A\n## x\nfoo\n## y\nbar\n"));
    const r = evaluateRetrieval(index, { k: 1, docs: [], examples: [], cases: [{ query: "bar", expect: [{ source: "A.md", title: "x" }, { source: "A.md", title: "y" }] }] });
    expect(r).toMatchObject({ hits: 1, recall: 1, mrr: 1 });
  });
});

describe("도구·패턴", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), "codeagent-pat-"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("search_nexacro_docs: 등급 read, 출처·줄과 함께 상위 조각", async () => {
    const project = tempProject({ "Dataset.md": "# Dataset\n## addColumn\n열을 더한다\n" });
    try {
      const built = buildNexacroIndex({ docs: [project.root] });
      const tool = searchNexacroDocsTool(built.file);
      expect(tool.classify({ query: "x" }, project.ctx())).toEqual({ grade: "read" });
      const r = await tool.run({ query: "addColumn" }, project.ctx());
      expect(r.output).toMatch(/^\[1\] 문서 project\/Dataset\.md:2 — Dataset > addColumn/);
      expect((await tool.run({ query: "zzzz" }, project.ctx())).output).toContain("찾은 조각이 없다");
    } finally {
      project.cleanup();
    }
  });

  it("사용자 패턴이 같은 이름의 내장을 대신하고 새 이름은 더해진다, 이름 규칙 밖은 읽지 않는다", async () => {
    expect(listPatterns(undefined).map((p) => p.name)).toEqual(BUILTIN_PATTERNS.map((p) => p.name));
    const prepared = preparePattern("transaction", dir);
    expect(prepared.created).toBe(true);
    writeFileSync(prepared.file, "# 우리 회사 호출\n내용");
    writeFileSync(path.join(dir, "my-popup.md"), "# 팝업\nx");
    writeFileSync(path.join(dir, "Bad Name.md"), "# x");
    const list = listPatterns(dir);
    expect(list.find((p) => p.name === "transaction")).toMatchObject({ title: "우리 회사 호출", source: "user" });
    expect(list.at(-1)).toMatchObject({ name: "my-popup", source: "user" });
    expect(list.some((p) => p.name === "Bad Name")).toBe(false);
    expect(readPattern("../x", dir)).toBeUndefined();
    expect(() => preparePattern("../x", dir)).toThrow();
    const tool = nexacroPatternTool(dir);
    const ctx = tempProject();
    try {
      expect((await tool.run({}, ctx.ctx())).output).toContain("- my-popup: 팝업 (사용자)");
      expect((await tool.run({ name: "dataset-loop" }, ctx.ctx())).output).toContain("getRowCount");
      expect((await tool.run({ name: "none" }, ctx.ctx())).ok).toBe(false);
    } finally {
      ctx.cleanup();
    }
  });

  it("시스템 프롬프트의 넥사크로 줄은 넥사크로 프로젝트일 때만, 색인 유무에 따라", () => {
    const base = { root: "/p", vcs: "git", subprojects: [] };
    expect(projectContext(base)).not.toContain("넥사크로");
    expect(projectContext({ ...base, nexacro: { docs: true } })).toContain("search_nexacro_docs");
    expect(projectContext({ ...base, nexacro: { docs: false } })).not.toContain("search_nexacro_docs");
  });
});

describe("에이전트에 싣기", () => {
  let home: TempProject;
  let project: TempProject | undefined;
  beforeAll(() => {
    home = tempProject();
  });
  afterAll(() => home.cleanup());
  afterEach(() => {
    project?.cleanup();
    project = undefined;
  });

  async function toolNames(files: Record<string, string>, goal = "아무것도"): Promise<{ names: string[]; system: string }> {
    project = tempProject(files);
    const provider = new ScriptedProvider([answer("끝")]);
    const profile = settings.profiles["gemma-small"];
    if (profile === undefined) throw new Error("프로필 없음");
    await new Agent({
      projectRoot: project.root,
      settings: parseSettings(DEFAULT_SETTINGS, "test"),
      provider,
      profile,
      modelLabel: "fake",
      mode: "auto",
      plan: false,
      approver: () => Promise.resolve({ approved: true }),
      dirs: { configDir: path.join(home.base, "config"), dataDir: path.join(home.base, "data") },
      onEvent: () => undefined,
    }).run(goal);
    const req = provider.requests[0];
    return { names: req?.tools?.map((t) => t.name) ?? [], system: req?.messages.map((m) => (typeof m.content === "string" ? m.content : "")).join("\n") ?? "" };
  }

  it("색인이 없으면 패턴·린트만, 색인이 생기면 검색 도구도. 넥사크로가 아니면 아무것도", async () => {
    const nx = { "App.xprj": "<x/>", "Base/A.xfdl": '<FDL version="2.1"><Form id="A"/></FDL>' };
    let r = await toolNames(nx);
    expect(r.names).toEqual(expect.arrayContaining(["nexacro_lint", "nexacro_pattern"]));
    expect(r.names).not.toContain("search_nexacro_docs");
    project?.cleanup();
    saveNexacroIndex(path.join(home.base, "data"), buildNexacroIndex({ docs: [path.join(repoRoot, "eval", "retrieval", "nexacro", "docs")] }));
    r = await toolNames(nx);
    expect(r.names).toContain("search_nexacro_docs");
    expect(r.system).toContain("search_nexacro_docs 로 문서");
    project?.cleanup();
    // 넥사크로 작업이면 지시문으로 찾은 조각을 참조 자료로 싣는다(M31 뒤 — 모델이 검색 도구를 부르지 않았다)
    r = await toolNames(nx, "그리드에 열을 추가하고 Cell 바인딩을 한다");
    expect(r.system).toContain("# 넥사크로 참조 자료");
    expect(r.system).toContain("Grid");
    project?.cleanup();
    r = await toolNames({ "a.txt": "x" });
    expect(r.names.filter((n) => n.includes("nexacro"))).toEqual([]);
  }, 60000);
});

describe("작업 전 참조 자료", () => {
  const sp = (p: string, ...languages: string[]) => ({ path: p, languages });
  it("넥사크로만 있거나 지시문이 넥사크로를 말할 때만", () => {
    expect(wantsNexacroReference("버튼 글자를 바꿔라", [sp("", "nexacro")])).toBe(true);
    expect(wantsNexacroReference("서비스 테스트를 고쳐라", [sp("", "java"), sp("ui", "nexacro")])).toBe(false);
    expect(wantsNexacroReference("ui/Base/A.xfdl 의 버튼", [sp("", "java"), sp("ui", "nexacro")])).toBe(true);
    expect(wantsNexacroReference("ui 화면에 열 추가", [sp("", "java"), sp("ui", "nexacro")])).toBe(true);
    expect(wantsNexacroReference("넥사크로 화면", [sp("", "java")])).toBe(false);
  });
  it("지시문으로 찾은 조각을 상한까지, 없으면 싣지 않는다", () => {
    const index = buildNexacroIndex({ docs: [path.join(repoRoot, "eval", "retrieval", "nexacro", "docs")] }).file;
    const r = nexacroReference(index, "transaction 콜백에서 오류를 알린다");
    expect(r?.titles.length).toBeLessThanOrEqual(REFERENCE_LIMIT);
    expect(r?.text).toContain("transaction");
    expect(nexacroReference(index, "zzzqqq")).toBeUndefined();
  });
});
