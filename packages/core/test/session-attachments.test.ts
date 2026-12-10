import { describe, expect, it } from "vitest";
import { ProjectFs } from "../src/fs/project-fs.js";
import { renderAttachments } from "../src/session/attachments.js";
import { settings, tempProject } from "./helpers/project.js";

describe("채팅에 붙인 맥락(UI 2단계)", () => {
  it("파일·선택 영역·진단을 붙이고, .agentignore 대상·프로젝트 밖은 빼고 이유를 남긴다", async () => {
    const p = tempProject({ "src/a.ts": "line1\nline2\nline3\nline4\n", ".env": "SECRET=1\n", "README.md": "```js\nx\n```\n" });
    try {
      const fs = new ProjectFs(p.root, { files: settings.files });
      const r = await renderAttachments(
        [
          { kind: "file", path: "README.md" },
          { kind: "selection", path: "src/a.ts", startLine: 2, endLine: 3 },
          { kind: "diagnostics", items: [{ path: "src/a.ts", line: 1, severity: "error", message: "타입 오류" }] },
          { kind: "file", path: ".env" },
          { kind: "file", path: "../밖.txt" },
        ],
        { fs, limits: { maxLines: 100, maxChars: 10_000 } },
      );
      expect(r.text).toContain("## 사용자가 붙인 맥락");
      expect(r.text).toContain("line2\nline3");
      expect(r.text).not.toContain("line4");
      expect(r.text).toContain("타입 오류");
      // 내용에 ``` 가 있으면 더 긴 울타리를 쓴다
      expect(r.text).toContain("````");
      expect(r.text).not.toContain("SECRET");
      expect(r.skipped.length).toBe(2);
    } finally {
      p.cleanup();
    }
  });

  it("전체 글자 수 한도를 넘으면 자른다", async () => {
    const p = tempProject({ "big.txt": "가".repeat(5000) + "\n" });
    try {
      const fs = new ProjectFs(p.root, { files: settings.files });
      const r = await renderAttachments([{ kind: "file", path: "big.txt" }], { fs, limits: { maxLines: 100, maxChars: 1000 } });
      expect(r.text.length).toBeLessThan(1600);
    } finally {
      p.cleanup();
    }
  });
});
