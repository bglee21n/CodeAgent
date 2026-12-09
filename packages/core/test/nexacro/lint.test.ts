import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Agent } from "../../src/agent/agent.js";
import type { TaskEvent } from "../../src/agent/events.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import { applyWorkspace } from "../../src/config/narrow.js";
import { runNexacroCheck } from "../../src/nexacro/check.js";
import { lintXfdl, newDiagnostics, type NexacroDiagnostic } from "../../src/nexacro/lint.js";
import { parseXml } from "../../src/nexacro/xml.js";
import { detectSubprojects, verifyLabel } from "../../src/project/subprojects.js";
import { actionFor, MODES } from "../../src/policy/table.js";
import { nexacroLintTool } from "../../src/tools/nexacro-tools.js";
import { settings, tempProject, type TempProject } from "../helpers/project.js";
import { ScriptedProvider, answer, call } from "../helpers/scripted.js";

const repoRoot = path.resolve(import.meta.dirname, "../../../..");
const task = (rel: string): string => readFileSync(path.join(repoRoot, "eval", "tasks", ...rel.split("/")), "utf8");

/** 작은 폼: 레이아웃 몸통·Objects·Bind·Script 를 갈아 끼운다 */
function form(parts: { layout?: string; objects?: string; bind?: string; script?: string; formAttrs?: string } = {}): string {
  return [
    '<?xml version="1.0" encoding="utf-8"?>',
    '<FDL version="2.1">',
    `  <Form id="F" ${parts.formAttrs ?? ""}>`,
    "    <Layouts>",
    '      <Layout height="720" width="1280">',
    parts.layout ?? '        <Button id="btn" onclick="btn_onclick"/>',
    "      </Layout>",
    "    </Layouts>",
    "    <Objects>",
    parts.objects ?? '      <Dataset id="ds"><ColumnInfo><Column id="A" type="STRING"/><ConstColumn id="K" value="1"/></ColumnInfo></Dataset>',
    "    </Objects>",
    "    <Bind>",
    parts.bind ?? "",
    "    </Bind>",
    parts.script ?? '    <Script type="xscript5.1"><![CDATA[\nthis.btn_onclick = function(obj, e) {};\n]]></Script>',
    "  </Form>",
    "</FDL>",
  ].join("\n");
}

const rules = (source: string): string[] => lintXfdl(source).diagnostics.map((d) => `${d.rule}:${d.severity}:${d.line}`);

describe("XML 파서", () => {
  it("요소·속성 줄과 열, 엔티티, CDATA", () => {
    const r = parseXml('<?xml version="1.0"?>\n<!-- c -->\n<A x="1 &amp; 2">\n  <B y=\'&#65;&#x42;\'/>t<![CDATA[<raw>]]>\n</A>\n');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.root.attrs.get("x")).toEqual({ value: "1 & 2", line: 3, column: 4 });
    expect(r.root.children[0]).toMatchObject({ name: "B", line: 4, column: 3 });
    expect(r.root.children[0]?.attrs.get("y")?.value).toBe("AB");
    expect(r.root.text).toContain("t<raw>");
  });

  it.each([
    ["<A><B></A>", 1, "닫는 태그 </A> 가 여는 태그 <B>"],
    ['<A x=1/>', 1, "따옴표가 없습니다"],
    ['<A x="1><B y="2"/></A>', 1, "< 가 있습니다"],
    ["<A>\n<B>", 2, "닫히지 않았습니다"],
    ['<!DOCTYPE A [<!ENTITY e SYSTEM "file:///c:/x">]><A>&e;</A>', 1, "DOCTYPE"],
    ["<A>&nope;</A>", 1, "알 수 없는 엔티티"],
    ["<A>a & b</A>", 1, "&amp;"],
    ['<A x="1" x="2"/>', 1, "두 번"],
    ["<A/><B/>", 1, "뒤에 내용"],
  ])("형식 오류 %s → %i줄", (source, line, message) => {
    const r = parseXml(source);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.error.line).toBe(line);
    expect(r.error.message).toContain(message);
  });
});

describe("넥사크로 린트 규칙", () => {
  it("평가 과제의 기대 결과·원본은 통과하고, 일부러 틀린 바인딩은 정확한 줄을 짚는다", () => {
    for (const rel of [
      "nexacro-add-column/expected/Base/EmpList.xfdl",
      "nexacro-button-text/expected/Base/EmpList.xfdl",
      "nexacro-fix-binding/expected/Base/EmpList.xfdl",
      "mixed-java-nexacro-ui/expected/ui/Base/EmpList.xfdl",
      "nexacro-add-column/repo/Base/EmpList.xfdl",
    ]) {
      expect(lintXfdl(task(rel)).diagnostics, rel).toEqual([]);
    }
    expect(lintXfdl(task("nexacro-fix-binding/repo/Base/EmpList.xfdl")).diagnostics).toEqual([
      { rule: "bind-column", severity: "error", line: 46, column: 80, message: 'BindItem item0(edt_name) 의 columnid "EMP_NAEM" 가 Dataset "ds_emp" 에 없다' },
    ]);
  });

  it("XML 형식 오류는 그 줄 하나만", () => {
    const broken = form().replace('<Button id="btn" onclick="btn_onclick"/>', '<Button id="btn" onclick="btn_onclick">');
    // 닫히지 않은 Button 은 다음 닫는 태그(</Layout>, 7줄)에서 드러난다 — 메시지가 여는 줄을 알린다
    expect(rules(broken)).toEqual(["xml:error:7"]);
    expect(lintXfdl(broken).diagnostics[0]?.message).toContain("<Button>(6줄)");
  });

  it("id 중복: 같은 범위만(다른 Layout·Div 안은 따로), Objects 안", () => {
    expect(rules(form({ layout: '<Button id="a"/>\n<Edit id="a"/>', script: "" }))).toEqual(["duplicate-id:error:7"]);
    const layouts = form({ layout: '<Div id="d"><Layouts><Layout><Button id="a"/></Layout></Layouts></Div>\n<Button id="a"/>', script: "" });
    expect(rules(layouts)).toEqual([]);
    const grid = form({ layout: '<Grid id="g" binddataset="ds"><Formats><Format id="default"/><Format id="default2"/></Formats></Grid>', script: "" });
    expect(rules(grid)).toEqual([]);
    expect(rules(form({ objects: '<Dataset id="ds"/>\n<Dataset id="ds"/>', layout: "" , script: "" }))).toEqual(["duplicate-id:error:11"]);
  });

  it("Dataset·바인딩 열: Grid 셀, BindItem, ConstColumn, 전역 @, innerdataset 은 경고", () => {
    const grid = (cells: string, ds = "ds") =>
      form({ layout: `<Grid id="g" binddataset="${ds}"><Formats><Format id="default"><Band id="body">${cells}</Band></Format></Formats></Grid>`, script: "" });
    expect(rules(grid('<Cell text="bind:A"/><Cell col="1" text="bind:K"/>'))).toEqual([]);
    expect(lintXfdl(grid('<Cell text="bind:B"/>')).diagnostics[0]?.message).toBe('g 의 셀 text="bind:B" — Dataset "ds" 에 열 "B" 이 없다');
    expect(rules(grid('<Cell text="bind:B"/>', "ds_none"))).toEqual(["dataset-missing:error:6"]);
    expect(rules(grid('<Cell text="bind:B"/>', "@ds_global"))).toEqual([]);
    expect(rules(form({ layout: '<Combo id="c" innerdataset="ds_code"/>', script: "" }))).toEqual(["dataset-missing:warning:6"]);
    expect(rules(form({ layout: "", script: "", bind: '<BindItem id="i" compid="e" propid="value" datasetid="ds" columnid="A"/>' }))).toEqual([]);
    expect(rules(form({ layout: "", script: "", bind: '<BindItem id="i" compid="e" propid="value" datasetid="ds" columnid="Z"/>' }))).toEqual(["bind-column:error:13"]);
    expect(rules(form({ layout: "", script: "", bind: '<BindItem id="i" compid="e" propid="value" datasetid="dz" columnid="A"/>' }))).toEqual(["dataset-missing:error:13"]);
  });

  it("이벤트 함수: this.fn = …·function fn(·this.fn 표기, include 면 경고, 외부 Script 는 건너뜀", () => {
    expect(rules(form())).toEqual([]);
    expect(rules(form({ layout: '<Button id="b" onclick="this.fn_a"/>', script: "<Script><![CDATA[function fn_a(obj, e) {}]]></Script>" }))).toEqual([]);
    expect(rules(form({ layout: '<Button id="b" onclick="fn_x"/>' }))).toEqual(["event-function:error:6"]);
    expect(rules(form({ formAttrs: 'onload="F_onload"' }))).toEqual(["event-function:error:3"]);
    expect(rules(form({ layout: '<Button id="b" onclick="fn_x"/>', script: '<Script><![CDATA[include "lib::common.xjs";\n]]></Script>' }))).toEqual(["event-function:warning:6"]);
    const external = lintXfdl(form({ layout: '<Button id="b" onclick="fn_x"/>', script: '<Script src="x.xjs"/>' }));
    expect(external.diagnostics).toEqual([]);
    expect(external.notes.join()).toContain("외부 파일");
  });

  it("컴포넌트·속성 이름: 목록이 없으면 알림만, 있으면 경고", () => {
    expect(lintXfdl(form()).notes.join()).toContain("목록이 없어");
    const catalog = new Map([["Button", new Set(["id", "text"])]]);
    // left·top·taborder 같은 공통 배치 속성은 목록에 없어도 받는다(M31 모의 설치)
    const r = lintXfdl(form({ layout: '<Button id="b" txet="x" left="1" top="2" width="3" height="4" taborder="0"/>\n<MyComp id="m"/>', script: "" }), { catalog });
    expect(r.diagnostics.map((d) => `${d.rule}:${d.severity}:${d.message}`)).toEqual([
      "component-name:warning:<Button> 의 속성 txet 이 목록에 없다",
      "component-name:warning:컴포넌트 <MyComp> 이 목록에 없다(사용자 정의 컴포넌트일 수 있다)",
    ]);
  });

  it("새 진단만: 규칙·메시지로 세고 줄은 보지 않는다", () => {
    const d = (message: string, line: number): NexacroDiagnostic => ({ rule: "bind-column", severity: "error", line, column: 1, message });
    expect(newDiagnostics([d("a", 1), d("b", 2)], [d("a", 5), d("b", 6), d("a", 9), d("c", 1)]).map((x) => `${x.message}${x.line}`)).toEqual(["a9", "c1"]);
  });
});

describe("검사기·도구·설정", () => {
  let project: TempProject;
  beforeAll(() => {
    project = tempProject({ "App.xprj": "<x/>", "Base/A.xfdl": task("nexacro-fix-binding/repo/Base/EmpList.xfdl"), "Base/B.xfdl": form() });
  });
  afterAll(() => project.cleanup());

  it("원래 있던 오류는 세지 않고 알린다, 작업 시작 내용이 없으면 모두 센다", async () => {
    const fs = project.ctx().fs;
    const same = await runNexacroCheck(fs, ["Base/A.xfdl"], (rel) => Promise.resolve(readFileSync(path.join(project.root, rel))));
    expect(same).toMatchObject({ ok: true, newErrors: 0 });
    expect(same.output).toContain("원래 있던 진단 1개는 세지 않았다");
    const none = await runNexacroCheck(fs, ["Base/A.xfdl"], null);
    expect(none).toMatchObject({ ok: false, newErrors: 1 });
    expect(none.output).toContain("Base/A.xfdl:46:80 [error] bind-column");
    const brandNew = await runNexacroCheck(fs, ["Base/A.xfdl", "x.js"], () => Promise.resolve(undefined));
    expect(brandNew.ok).toBe(false);
    expect(await runNexacroCheck(fs, ["x.js"], null)).toMatchObject({ ok: true, output: "바뀐 xfdl 이 없다" });
  });

  it("서브 프로젝트에 검사기가 붙는다, 워크스페이스는 빼기만", () => {
    const sp = detectSubprojects(project.ctx().fs, settings).subprojects[0];
    expect(sp).toMatchObject({ languages: ["nexacro"], verifyCommands: [], verifyCheckers: ["nexacro-lint"] });
    // 시스템 프롬프트·CLI 의 검증 표시(검사기만 있어도 "(없음)" 이 아니다)
    expect(sp === undefined ? "" : verifyLabel(sp)).toBe("nexacro-lint(내장 검사)");
    const off = applyWorkspace(settings, { languages: { nexacro: { verifyCheckers: [] } } });
    expect(off.settings.languages["nexacro"]?.verifyCheckers).toEqual([]);
    const add = applyWorkspace(settings, { languages: { html: { verifyCheckers: ["nexacro-lint"] } } });
    expect(add.rejected.map((r) => r.key)).toEqual(["languages.html.verifyCheckers"]);
    expect(add.settings.languages["html"]?.verifyCheckers).toBeUndefined();
  });

  it("nexacro_lint 도구: 등급 read, 원래 있던 진단도 모두", async () => {
    const c = await nexacroLintTool.classify({ path: "Base/A.xfdl" }, project.ctx());
    for (const mode of MODES) expect(actionFor(c.grade, mode)).toBe("auto");
    const r = await nexacroLintTool.run({ path: "Base/A.xfdl" }, project.ctx());
    expect(r.output).toContain("Base/A.xfdl: 오류 1 · 경고 0");
    expect(await nexacroLintTool.run({ path: "App.xprj" }, project.ctx())).toMatchObject({ ok: false });
  });
});

describe("에이전트 검증 단계", () => {
  let home: TempProject;
  let project: TempProject | undefined;
  const savedHome = process.env.CODEAGENT_HOME;
  beforeAll(() => {
    home = tempProject();
    process.env.CODEAGENT_HOME = home.base;
  });
  afterAll(() => {
    if (savedHome === undefined) delete process.env.CODEAGENT_HOME;
    else process.env.CODEAGENT_HOME = savedHome;
    home.cleanup();
  });
  afterEach(() => {
    project?.cleanup();
    project = undefined;
  });

  function run(provider: ScriptedProvider) {
    const events: TaskEvent[] = [];
    const profile = settings.profiles["gemma-small"];
    if (profile === undefined) throw new Error("프로필 없음");
    const agent = new Agent({
      projectRoot: project?.root ?? "",
      settings: parseSettings(DEFAULT_SETTINGS, "test"),
      provider,
      profile,
      modelLabel: "fake",
      mode: "auto",
      plan: false,
      approver: () => Promise.resolve({ approved: true }),
      dirs: { configDir: path.join(home.base, "config"), dataDir: path.join(home.base, "data") },
      onEvent: (e) => events.push(e),
    });
    return { agent, events };
  }

  it("새로 생긴 오류는 검증 실패 → 모델이 고치면 완료, 원래 있던 오류는 실패가 아니다", async () => {
    project = tempProject({ "App.xprj": "<x/>", "Base/EmpList.xfdl": task("nexacro-fix-binding/repo/Base/EmpList.xfdl") });
    const provider = new ScriptedProvider([
      call("edit_file", { path: "Base/EmpList.xfdl", old_text: 'text="bind:PHONE"', new_text: 'text="bind:TEL"' }),
      answer("고쳤다"),
      call("edit_file", { path: "Base/EmpList.xfdl", old_text: 'text="bind:TEL"', new_text: 'text="bind:PHONE"' }),
      answer("다시 고쳤다"),
    ]);
    const { agent, events } = run(provider);
    const result = await agent.run("전화 열 바인딩을 바꿔라");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).toContain("nexacro_lint");
    const verifies = events.flatMap((e) => (e.type === "verify" ? [e] : []));
    expect(verifies.map((v) => `${v.command}:${v.ok}`)).toEqual(["nexacro-lint:false", "nexacro-lint:true"]);
    expect(verifies[0]?.output).toContain('열 "TEL" 이 없다');
    expect(verifies[0]?.output).not.toContain("EMP_NAEM");
    expect(verifies[0]?.output).toContain("원래 있던 진단 1개는 세지 않았다");
    const retry = provider.requests[2]?.messages.at(-1)?.content ?? "";
    expect(retry).toContain("[nexacro-lint]");
    expect(result.status).toBe("done");
  }, 60000);

  it("넥사크로가 아닌 프로젝트에는 도구를 싣지 않는다", async () => {
    project = tempProject({ "a.txt": "x" });
    const provider = new ScriptedProvider([answer("끝")]);
    await run(provider).agent.run("아무것도");
    expect(provider.requests[0]?.tools?.map((t) => t.name)).not.toContain("nexacro_lint");
  });
});
