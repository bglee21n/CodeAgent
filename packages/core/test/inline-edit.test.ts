import { describe, expect, it } from "vitest";
import { extractReplacement, inlineEditMessages } from "../src/session/inline-edit.js";

const NL = String.fromCharCode(10);
const CRLF = String.fromCharCode(13, 10);
const lines = (...xs: string[]): string => xs.join(NL);

describe("인라인 편집 — 모델 입력·답 해석", () => {
  it("고른 줄·앞뒤 맥락·지시를 넣고, 내용의 ``` 보다 긴 울타리를 쓴다", () => {
    const messages = inlineEditMessages({ path: "a.md", startLine: 3, endLine: 4, selected: lines("```js", "x", "```"), before: "앞", after: "", instruction: "고쳐", languageId: "markdown" });
    expect(messages).toHaveLength(2);
    const user = String(messages[1]?.content);
    expect(user).toContain("a.md (3–4줄)");
    expect(user).toContain("````markdown");
    expect(user).toContain("지시: 고쳐");
    expect(user).not.toContain("뒤 맥락");
  });

  it("답에서 가장 긴 코드 블록을 꺼내고, 원래 줄의 끝 줄바꿈·CRLF 를 따른다", () => {
    expect(extractReplacement(lines("설명", "```ts", "const a = 1;", "const b = 2;", "```", "끝"), "x")).toBe(lines("const a = 1;", "const b = 2;"));
    expect(extractReplacement("그냥 글", "x" + NL)).toBe("그냥 글" + NL);
    expect(extractReplacement(lines("```", "a", "b", "```"), "x" + CRLF + "y")).toBe("a" + CRLF + "b");
    // 잘린 답(닫는 울타리 없음)
    expect(extractReplacement(lines("```java", "int x;"), "y")).toBe("int x;");
  });
});
