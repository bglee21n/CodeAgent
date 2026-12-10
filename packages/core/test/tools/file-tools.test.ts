import { readFileSync } from "node:fs";
import iconv from "iconv-lite";
import { afterEach, describe, expect, it } from "vitest";
import { editFileTool, findFilesTool, readFileTool, searchTextTool, writeFileTool } from "../../src/tools/file-tools.js";
import { tempProject, type TempProject } from "../helpers/project.js";

let project: TempProject | undefined;
afterEach(() => {
  project?.cleanup();
  project = undefined;
});

function setup(files: Record<string, string | Buffer>): TempProject {
  project = tempProject(files);
  return project;
}

describe("read_file", () => {
  it("줄 번호·인코딩을 보여 주고 offset·limit 으로 나눠 읽는다", async () => {
    const p = setup({ "a.txt": "one\ntwo\nthree\nfour\n" });
    const result = await readFileTool.run({ path: "a.txt", offset: 2, limit: 2 }, p.ctx());
    expect(result.ok).toBe(true);
    expect(result.output).toBe("파일: a.txt (인코딩 utf8, 줄바꿈 lf, 총 4줄)\n2\ttwo\n3\tthree\n… 3줄까지 표시. 이어 읽으려면 offset=4");
  });

  it("CP949 파일을 한글로 읽는다", async () => {
    const p = setup({ "Legacy.java": iconv.encode("// 주문\r\nclass A {}\r\n", "cp949") });
    const result = await readFileTool.run({ path: "Legacy.java" }, p.ctx());
    expect(result.output).toContain("인코딩 cp949, 줄바꿈 crlf");
    expect(result.output).toContain("1\t// 주문");
  });

  it("없는 파일·바이너리·막힌 파일은 실패", async () => {
    const p = setup({ "img.png": Buffer.from([0x89, 0x50, 0x00, 0x00]), ".env": "K=1" });
    expect((await readFileTool.run({ path: "none.txt" }, p.ctx())).output).toContain("파일이 없습니다");
    expect((await readFileTool.run({ path: "img.png" }, p.ctx())).output).toContain("바이너리");
    expect((await readFileTool.run({ path: ".env" }, p.ctx())).output).toContain(".agentignore");
  });
});

describe("find_files·search_text", () => {
  const files = {
    "src/Order.java": "class Order { int total; }",
    "src/util/Strings.java": "// 문자열\nclass Strings {}",
    "web/app.js": "const total = 1;",
    "web/legacy.js": iconv.encode("// 합계 계산\nvar total;", "cp949"),
    "node_modules/x/total.js": "total",
  };

  it("find_files: 이름 글롭·경로 글롭·하위 폴더", async () => {
    const p = setup(files);
    expect((await findFilesTool.run({ pattern: "*.java" }, p.ctx())).output).toBe("src/Order.java\nsrc/util/Strings.java");
    expect((await findFilesTool.run({ pattern: "src/util/**" }, p.ctx())).output).toBe("src/util/Strings.java");
    expect((await findFilesTool.run({ pattern: "*.js", path: "web" }, p.ctx())).output).toBe("web/app.js\nweb/legacy.js");
  });

  it("search_text: 글·대소문자 무시·정규식·글롭, 검색 제외 폴더는 보지 않는다", async () => {
    const p = setup(files);
    const plain = await searchTextTool.run({ query: "total" }, p.ctx());
    expect(plain.output.split("\n")).toEqual(["src/Order.java:1: class Order { int total; }", "web/app.js:1: const total = 1;", "web/legacy.js:2: var total;"]);
    expect((await searchTextTool.run({ query: "합계" }, p.ctx())).output).toBe("web/legacy.js:1: // 합계 계산");
    expect((await searchTextTool.run({ query: "CLASS", ignoreCase: true, glob: "*.java" }, p.ctx())).output.split("\n")).toHaveLength(2);
    expect((await searchTextTool.run({ query: "^const\\s", regex: true }, p.ctx())).output).toBe("web/app.js:1: const total = 1;");
    expect((await searchTextTool.run({ query: "(", regex: true }, p.ctx())).output).toContain("정규식 오류");
  });
});

describe("edit_file", () => {
  it("한 곳을 바꾸고 diff 를 돌려준다", async () => {
    const p = setup({ "a.ts": "const a = 1;\nconst b = 2;\n" });
    const result = await editFileTool.run({ path: "a.ts", old_text: "const b = 2;", new_text: "const b = 3;" }, p.ctx());
    expect(result.ok).toBe(true);
    expect(result.changedFiles).toEqual(["a.ts"]);
    expect(result.diff).toContain("-const b = 2;");
    expect(result.diff).toContain("+const b = 3;");
    expect(readFileSync(p.file("a.ts"), "utf8")).toBe("const a = 1;\nconst b = 3;\n");
  });

  it("CP949·CRLF 파일은 같은 인코딩·줄바꿈으로 쓴다(모델이 \\r\\n 을 보내도)", async () => {
    const p = setup({ "A.java": iconv.encode("// 주문\r\nint x = 0;\r\n", "cp949") });
    const result = await editFileTool.run({ path: "A.java", old_text: "// 주문\r\nint x = 0;", new_text: "// 주문 처리\nint x = 1;" }, p.ctx());
    expect(result.ok).toBe(true);
    expect(readFileSync(p.file("A.java")).equals(iconv.encode("// 주문 처리\r\nint x = 1;\r\n", "cp949"))).toBe(true);
  });

  it("CP949 로 쓸 수 없는 글자는 거부한다", async () => {
    const p = setup({ "A.java": iconv.encode("// 주문\r\n", "cp949") });
    const result = await editFileTool.run({ path: "A.java", old_text: "주문", new_text: "주문 ✅" }, p.ctx());
    expect(result).toMatchObject({ ok: false });
    expect(result.output).toContain("CP949");
  });

  it("인코딩을 판정할 수 없는 파일은 고치지 않고, 승인 전에 precheck 로 거른다", async () => {
    const p = setup({ "weird.txt": Buffer.from([0x41, 0xff, 0xfe, 0xfd, 0x80, 0x42]) });
    const input = { path: "weird.txt", old_text: "A", new_text: "B" };
    expect(await editFileTool.precheck?.(input, p.ctx())).toMatchObject({ ok: false, output: expect.stringContaining("인코딩") });
    expect((await editFileTool.run(input, p.ctx())).ok).toBe(false);
  });

  it("precheck: 실행할 수 있는 호출은 undefined, 금지 경로는 위반으로", async () => {
    const p = setup({ "a.ts": "x\n", ".git/config": "[core]" });
    expect(await editFileTool.precheck?.({ path: "a.ts", old_text: "x", new_text: "y" }, p.ctx())).toBeUndefined();
    expect(await editFileTool.precheck?.({ path: ".git/config", old_text: "core", new_text: "x" }, p.ctx())).toMatchObject({ ok: false, violation: "forbidden" });
    expect(await writeFileTool.precheck?.({ path: "a.ts", content: "z" }, p.ctx())).toMatchObject({ ok: false });
    expect(await writeFileTool.precheck?.({ path: "b.ts", content: "z" }, p.ctx())).toBeUndefined();
  });

  it("못 찾거나 여러 번 나오면 실패하고 파일을 바꾸지 않는다", async () => {
    const p = setup({ "a.ts": "x\nx\n" });
    expect((await editFileTool.run({ path: "a.ts", old_text: "x", new_text: "y" }, p.ctx())).output).toContain("2번");
    expect((await editFileTool.run({ path: "a.ts", old_text: "z", new_text: "y" }, p.ctx())).output).toContain("찾을 수 없습니다");
    expect(readFileSync(p.file("a.ts"), "utf8")).toBe("x\nx\n");
  });

  it("금지 경로·막힌 파일·밖 경로는 실패", async () => {
    const p = setup({ ".git/config": "[core]", ".env": "K=1" });
    expect((await editFileTool.run({ path: ".git/config", old_text: "core", new_text: "x" }, p.ctx())).output).toContain("쓸 수 없는");
    expect((await editFileTool.run({ path: ".env", old_text: "K", new_text: "x" }, p.ctx())).output).toContain(".agentignore");
    expect((await editFileTool.run({ path: "../x.txt", old_text: "K", new_text: "x" }, p.ctx())).output).toContain("밖");
  });
});

describe("write_file", () => {
  it("새 파일을 UTF-8·LF 로 만들고 폴더도 만든다", async () => {
    const p = setup({});
    const result = await writeFileTool.run({ path: "src/new/한글.ts", content: "export const a = 1;\r\n" }, p.ctx());
    expect(result.ok).toBe(true);
    expect(readFileSync(p.file("src/new/한글.ts"), "utf8")).toBe("export const a = 1;\n");
  });

  it("있는 파일은 덮어쓰지 않는다", async () => {
    const p = setup({ "a.ts": "old" });
    expect((await writeFileTool.run({ path: "a.ts", content: "new" }, p.ctx())).output).toContain("이미 있는 파일");
    expect(readFileSync(p.file("a.ts"), "utf8")).toBe("old");
  });
});

describe("preview", () => {
  it("diff 를 돌려주고 파일은 바꾸지 않는다", async () => {
    const p = setup({ "a.ts": "const a = 1;\n" });
    const diff = await editFileTool.preview?.({ path: "a.ts", old_text: "1", new_text: "2" }, p.ctx());
    expect(diff).toContain("+const a = 2;");
    expect(readFileSync(p.file("a.ts"), "utf8")).toBe("const a = 1;\n");
    expect(await writeFileTool.preview?.({ path: "b.ts", content: "x" }, p.ctx())).toContain("+x");
    expect(await editFileTool.preview?.({ path: "a.ts", old_text: "zzz", new_text: "2" }, p.ctx())).toBeUndefined();
  });

  it("proposal 은 인코딩을 푼 바뀌기 전·후 전체 내용(LF)을 돌려주고 파일은 바꾸지 않는다", async () => {
    const p = setup({ "src/a.ts": "const a = 1;\r\nconst b = 2;\r\n" });
    const edit = await editFileTool.proposal?.({ path: "src/a.ts", old_text: "1", new_text: "3" }, p.ctx());
    expect(edit).toEqual({ path: "src/a.ts", before: "const a = 1;\nconst b = 2;\n", after: "const a = 3;\nconst b = 2;\n", created: false });
    expect(readFileSync(p.file("src/a.ts"), "utf8")).toBe("const a = 1;\r\nconst b = 2;\r\n");
    expect(await writeFileTool.proposal?.({ path: "b.ts", content: "x\r\ny" }, p.ctx())).toEqual({ path: "b.ts", before: "", after: "x\ny", created: true });
    expect(await editFileTool.proposal?.({ path: "src/a.ts", old_text: "zzz", new_text: "2" }, p.ctx())).toBeUndefined();
  });
});
