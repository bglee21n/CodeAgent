import iconv from "iconv-lite";
import { describe, expect, it } from "vitest";
import { applyEdit } from "../../src/fs/edit.js";
import { decodeText, detectEol, encodeText, unencodableInCp949 } from "../../src/fs/text.js";

describe("decodeText", () => {
  it("UTF-8 LF", () => {
    expect(decodeText(Buffer.from("가\n나\n", "utf8"))).toEqual({ text: "가\n나\n", encoding: "utf8", eol: "lf", binary: false });
  });

  it("UTF-8 BOM, CRLF 는 \\n 으로 맞춰 돌려준다", () => {
    const bytes = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("a\r\nb\r\n")]);
    expect(decodeText(bytes)).toEqual({ text: "a\nb\n", encoding: "utf8-bom", eol: "crlf", binary: false });
  });

  it("CP949(EUC-KR) 한글을 알아본다", () => {
    const bytes = iconv.encode("한글 주석\r\n", "cp949");
    expect(decodeText(bytes)).toMatchObject({ text: "한글 주석\n", encoding: "cp949", eol: "crlf" });
  });

  it("UTF-16LE BOM", () => {
    const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), iconv.encode("x\ny", "utf16le")]);
    expect(decodeText(bytes)).toMatchObject({ text: "x\ny", encoding: "utf16le", binary: false });
  });

  it("NUL 바이트가 있으면 바이너리", () => {
    expect(decodeText(Buffer.from([0x50, 0x4b, 0x00, 0x01])).binary).toBe(true);
  });

  it("UTF-8 도 CP949 도 아니면 unknown", () => {
    expect(decodeText(Buffer.from([0x41, 0xff, 0xfe, 0xfd, 0x80, 0x42])).encoding).toBe("unknown");
  });

  it("줄바꿈이 섞이면 mixed 이고 원문을 그대로 둔다", () => {
    expect(decodeText(Buffer.from("a\r\nb\nc"))).toMatchObject({ text: "a\r\nb\nc", eol: "mixed" });
    expect(detectEol("한 줄")).toBe("none");
  });
});

describe("encodeText", () => {
  it.each([
    ["utf8", "lf", Buffer.from("가\n나\n")],
    ["utf8-bom", "crlf", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("가\r\n나\r\n")])],
    ["cp949", "crlf", iconv.encode("가\r\n나\r\n", "cp949")],
  ] as const)("%s %s 로 읽고 다시 쓰면 바이트가 같다", (_encoding, _eol, bytes) => {
    const decoded = decodeText(bytes);
    expect(decoded.encoding).not.toBe("unknown");
    expect(encodeText(decoded.text, decoded.encoding as "utf8", decoded.eol).equals(bytes)).toBe(true);
  });

  it("EUC-KR·CRLF 파일의 한 줄을 고치면 그 줄의 바이트만 달라진다", () => {
    const lines = ["// 주문 처리", "int total = 0;", "// 합계를 구한다", "return total;", ""];
    const original = iconv.encode(lines.join("\r\n"), "cp949");
    const decoded = decodeText(original);
    const edited = applyEdit(decoded.text, "int total = 0;", "int total = 100; // 기본값");
    expect(edited.ok).toBe(true);
    if (!edited.ok) return;
    const written = encodeText(edited.text, "cp949", decoded.eol);
    const expected = iconv.encode(["// 주문 처리", "int total = 100; // 기본값", "// 합계를 구한다", "return total;", ""].join("\r\n"), "cp949");
    expect(written.equals(expected)).toBe(true);
    const before = iconv.encode("// 주문 처리\r\n", "cp949");
    expect(written.subarray(0, before.length).equals(original.subarray(0, before.length))).toBe(true);
  });
});

describe("unencodableInCp949", () => {
  it("한글·영문은 되고 이모지는 안 된다", () => {
    expect(unencodableInCp949("한글 abc ?")).toBeUndefined();
    expect(unencodableInCp949("확인 😀")).toBe("😀");
  });
});

describe("applyEdit", () => {
  it("한 번 나오면 바꾸고 줄 번호를 알려 준다", () => {
    expect(applyEdit("a\nb\nc\n", "b", "B")).toEqual({ ok: true, text: "a\nB\nc\n", line: 2 });
  });

  it.each([
    ["", "x", "비어"],
    ["a", "a", "같습니다"],
    ["zz", "y", "찾을 수 없습니다"],
    ["b", "B", "2번"],
  ])("old=%s → 오류", (oldText, newText, message) => {
    const result = applyEdit("a\nb\nc\nb\n", oldText, newText);
    expect(result.ok).toBe(false);
    expect((result as { error: string }).error).toContain(message);
  });
});
