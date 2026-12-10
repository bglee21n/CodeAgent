import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { findBundledGit } from "../../src/checkpoint/git.js";
import { CheckpointStore } from "../../src/checkpoint/store.js";
import { ProjectFs } from "../../src/fs/project-fs.js";
import { settings, tempProject, type TempProject } from "../helpers/project.js";

const gitExe = findBundledGit();

let project: TempProject | undefined;
afterEach(() => {
  project?.cleanup();
  project = undefined;
});

async function open(p: TempProject): Promise<CheckpointStore> {
  if (gitExe === undefined) throw new Error("동봉 MinGit 이 없습니다(npm run vendor:fetch)");
  const fs = new ProjectFs(p.root, { files: settings.files });
  return CheckpointStore.open({ fs, gitExe, gitDir: path.join(p.base, "data", "checkpoints"), maxFileBytes: 1024 * 1024 });
}

describe.runIf(process.platform === "win32")("체크포인트 — 파일별 줄 수·파일 하나 되돌리기(UI 2단계)", () => {
  it("numstat 은 파일마다 더한·뺀 줄 수를 준다", async () => {
    project = tempProject({ "a.txt": "1\n2\n3\n", "b.bin": Buffer.from([0, 1, 2]) });
    const store = await open(project);
    const start = await store.snapshot("시작");
    writeFileSync(project.file("a.txt"), "1\n2-수정\n3\n4\n");
    writeFileSync(project.file("b.bin"), Buffer.from([0, 9, 9, 9]));
    writeFileSync(project.file("새 파일.txt"), "x\n");
    const stats = await store.numstat(start.checkpoint.id);
    const by = Object.fromEntries(stats.map((s) => [s.path, s]));
    expect(by["a.txt"]).toEqual({ path: "a.txt", added: 2, removed: 1, binary: false });
    expect(by["b.bin"]?.binary).toBe(true);
    expect(by["새 파일.txt"]).toMatchObject({ added: 1, removed: 0 });
  }, 60000);

  it("restoreFile 은 그 파일만 되돌리고, 새로 만든 파일은 지우며, 되돌리기 전 체크포인트를 남긴다", async () => {
    project = tempProject({ "a.txt": "원래\n", "b.txt": "b\n" });
    const store = await open(project);
    const start = await store.snapshot("시작");
    writeFileSync(project.file("a.txt"), "바뀜\n");
    writeFileSync(project.file("b.txt"), "b 바뀜\n");
    writeFileSync(project.file("c.txt"), "새\n");

    const a = await store.restoreFile(start.checkpoint.id, "a.txt");
    expect(a.action).toBe("written");
    expect(readFileSync(project.file("a.txt"), "utf8")).toBe("원래\n");
    expect(readFileSync(project.file("b.txt"), "utf8")).toBe("b 바뀜\n");

    const c = await store.restoreFile(start.checkpoint.id, "c.txt");
    expect(c.action).toBe("deleted");
    expect(existsSync(project.file("c.txt"))).toBe(false);

    // 되돌리기 전 체크포인트로 다시 되살릴 수 있다
    await store.restoreFile(c.safety.id, "c.txt");
    expect(readFileSync(project.file("c.txt"), "utf8")).toBe("새\n");
  }, 60000);

  it("같은 저장소를 따로 연 저장소들이 동시에 써도 index.lock 으로 실패하지 않는다", async () => {
    project = tempProject({ "a.txt": "원래" });
    const store = await open(project);
    const start = await store.snapshot("시작");
    writeFileSync(project.file("a.txt"), "바뀜");
    const other = await open(project);
    // 작업 끝: 채팅의 파일별 줄 수(diff·numstat — 현재 상태를 색인에 쓴다)와 바로 누른 되돌리기가 겹친다
    const results = await Promise.all([
      other.diff(start.checkpoint.id, undefined, { stat: true }),
      other.numstat(start.checkpoint.id),
      store.restore(start.checkpoint.id),
      other.numstat(start.checkpoint.id),
      store.snapshot("뒤"),
    ]);
    expect(results[1]).toEqual([{ path: "a.txt", added: 1, removed: 1, binary: false }]);
    expect(readFileSync(project.file("a.txt"), "utf8")).toBe("원래");
  }, 60000);
});
