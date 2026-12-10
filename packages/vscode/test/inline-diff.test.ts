import { describe, expect, it } from "vitest";
import { lineSegments, mergedView, resolveHunk, shiftHunks } from "../src/model/inline-diff.js";

describe("인라인 편집 제안 — 줄 비교", () => {
  it("같은 줄·바뀐 묶음으로 나눈다", () => {
    const segs = lineSegments(["a", "b", "c", "d"], ["a", "B", "c", "d", "e"]);
    expect(segs).toEqual([
      { kind: "same", lines: ["a"] },
      { kind: "change", old: ["b"], new: ["B"] },
      { kind: "same", lines: ["c", "d"] },
      { kind: "change", old: [], new: ["e"] },
    ]);
  });

  it("바뀐 것이 없으면 같은 줄 하나", () => {
    expect(lineSegments(["x", "y"], ["x", "y"])).toEqual([{ kind: "same", lines: ["x", "y"] }]);
  });

  it("편집기에 넣을 글과 묶음 위치, 받기·버리기 뒤 위치 이동", () => {
    const view = mergedView(lineSegments(["a", "b", "c", "d"], ["a", "B", "c", "D1", "D2"]), 10);
    expect(view.lines).toEqual(["a", "b", "B", "c", "d", "D1", "D2"]);
    expect(view.hunks).toEqual([
      { id: 1, start: 11, old: ["b"], new: ["B"] },
      { id: 2, start: 14, old: ["d"], new: ["D1", "D2"] },
    ]);
    const accepted = resolveHunk(view.hunks, 1, true);
    expect(accepted?.remove).toEqual({ start: 11, count: 1 });
    expect(accepted?.hunks).toEqual([{ id: 2, start: 13, old: ["d"], new: ["D1", "D2"] }]);
    const rejected = resolveHunk(accepted?.hunks ?? [], 2, false);
    expect(rejected?.remove).toEqual({ start: 14, count: 2 });
    expect(rejected?.hunks).toEqual([]);
  });

  it("사용자가 묶음 밖을 고치면 위치만 옮기고, 묶음에 닿으면 끝낸다", () => {
    const hunks = [{ id: 1, start: 10, old: ["b"], new: ["B"] }];
    expect(shiftHunks(hunks, { startLine: 2, endLine: 2, addedLines: 3 })).toEqual([{ id: 1, start: 13, old: ["b"], new: ["B"] }]);
    expect(shiftHunks(hunks, { startLine: 20, endLine: 21, addedLines: 0 })).toEqual(hunks);
    expect(shiftHunks(hunks, { startLine: 11, endLine: 11, addedLines: 0 })).toBeUndefined();
  });
});
