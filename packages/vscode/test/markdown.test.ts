import { describe, expect, it } from "vitest";
import { parseInline, parseMarkdown } from "../src/model/markdown.js";

describe("채팅 마크다운", () => {
  it("문단·제목·가로줄", () => {
    expect(parseMarkdown("## 원인\n할인율이\n0 이 된다\n\n---\n끝")).toEqual([
      { t: "h", level: 2, c: [{ t: "text", v: "원인" }] },
      { t: "p", c: [{ t: "text", v: "할인율이\n0 이 된다" }] },
      { t: "hr" },
      { t: "p", c: [{ t: "text", v: "끝" }] },
    ]);
  });

  it("코드 블록: 언어, 안의 마크다운은 그대로, 닫히지 않은 블록(스트리밍)", () => {
    expect(parseMarkdown("```java\nint **a** = 1;\n```\n뒤")).toEqual([
      { t: "code", lang: "java", text: "int **a** = 1;", open: false },
      { t: "p", c: [{ t: "text", v: "뒤" }] },
    ]);
    expect(parseMarkdown("앞\n~~~\nx\n```\ny")).toEqual([
      { t: "p", c: [{ t: "text", v: "앞" }] },
      { t: "code", lang: "", text: "x\n```\ny", open: true },
    ]);
  });

  it("목록: 글머리·번호·들여쓰기·이어지는 줄", () => {
    expect(parseMarkdown("- 하나\n  - 둘\n    이어짐\n\n3. 셋\n4. 넷")).toEqual([
      {
        t: "ul",
        items: [
          { depth: 0, c: [{ t: "text", v: "하나" }] },
          { depth: 1, c: [{ t: "text", v: "둘" }, { t: "text", v: "\n" }, { t: "text", v: "이어짐" }] },
        ],
      },
      { t: "ol", start: 3, items: [{ depth: 0, c: [{ t: "text", v: "셋" }] }, { depth: 0, c: [{ t: "text", v: "넷" }] }] },
    ]);
  });

  it("인용", () => {
    expect(parseMarkdown("> 주의\n> 둘째 줄")).toEqual([{ t: "quote", c: [{ t: "text", v: "주의" }, { t: "text", v: "\n" }, { t: "text", v: "둘째 줄" }] }]);
  });

  it("인라인: 코드·굵게·기울임·링크, snake_case 는 기울임이 아니다, HTML 은 글자 그대로", () => {
    expect(parseInline("`a*b*` **굵게** *기울임* [문서](docs/a.md) max_read_lines <b>x</b>")).toEqual([
      { t: "code", v: "a*b*" },
      { t: "text", v: " " },
      { t: "bold", c: [{ t: "text", v: "굵게" }] },
      { t: "text", v: " " },
      { t: "em", c: [{ t: "text", v: "기울임" }] },
      { t: "text", v: " " },
      { t: "link", c: [{ t: "text", v: "문서" }], href: "docs/a.md" },
      { t: "text", v: " max_read_lines <b>x</b>" },
    ]);
    expect(parseInline("2 * 3 = 6, \\*별\\*")).toEqual([{ t: "text", v: "2 * 3 = 6, *별*" }]);
  });
});
