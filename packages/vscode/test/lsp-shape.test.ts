import { describe, expect, it } from "vitest";
import { codeText, lineOf, sameAsDisk, severityName } from "../src/model/lsp-shape.js";

const bytes = (s: string): Uint8Array => new TextEncoder().encode(s);

describe("LSP 응답 모양(M27)", () => {
  it("심각도·코드", () => {
    expect([0, 1, 2, 3].map(severityName)).toEqual(["error", "warning", "info", "hint"]);
    expect(codeText(2322)).toBe("2322");
    expect(codeText("no-undef")).toBe("no-undef");
    expect(codeText({ value: 7, target: {} })).toBe("7");
    expect(codeText(undefined)).toBeUndefined();
  });

  it("디스크와 문서 비교: 줄 끝·BOM 무시, UTF-8 이 아니면 모른다", () => {
    expect(sameAsDisk(bytes("﻿a\r\nb"), "a\nb")).toBe(true);
    expect(sameAsDisk(bytes("a"), "b")).toBe(false);
    expect(sameAsDisk(new Uint8Array([0xc7, 0xd1]), "한")).toBeUndefined();
  });

  it("미리 보기 한 줄", () => {
    expect(lineOf(bytes("x\r\n   export function greet() {  \n"), 1)).toBe("export function greet() {");
    expect(lineOf(bytes("x"), 5)).toBeUndefined();
  });
});
