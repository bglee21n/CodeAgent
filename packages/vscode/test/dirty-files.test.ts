import { describe, expect, it } from "vitest";
import { dirtyAmong, overwriteMessage, relativeTo } from "../src/model/dirty-files.js";

describe("저장하지 않은 편집기 파일(M23)", () => {
  it("절대 경로 → 프로젝트 기준 상대 경로", () => {
    expect(relativeTo("D:\\work\\shop", "d:\\WORK\\shop\\src\\A.java")).toBe("src/A.java");
    expect(relativeTo("D:\\work\\shop\\", "D:\\work\\shop\\a.txt")).toBe("a.txt");
    expect(relativeTo("D:\\work\\shop", "D:\\work\\shopping\\a.txt")).toBeUndefined();
    expect(relativeTo("D:\\work\\shop", "D:\\work\\shop")).toBeUndefined();
    expect(relativeTo("/w/shop", "/w/Shop/a.txt", false)).toBeUndefined();
  });

  it("물은 경로 가운데 수정 중인 것만, 물은 표기 그대로", () => {
    expect(dirtyAmong(["src/A.java", "b.txt"], ["SRC/a.java"])).toEqual(["src/A.java"]);
    expect(dirtyAmong(["src/A.java"], ["SRC/a.java"], false)).toEqual([]);
    expect(dirtyAmong(["a.txt"], [])).toEqual([]);
  });

  it("알림 문구는 세 개까지 이름을 적는다", () => {
    expect(overwriteMessage(["a", "b", "c", "d", "e"])).toContain("a, b, c 외 2개");
    expect(overwriteMessage(["a"])).toContain("저장한 뒤 진행");
  });
});
