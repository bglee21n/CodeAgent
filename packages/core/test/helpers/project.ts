import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import type { Settings } from "../../src/config/schema.js";
import { ProjectFs } from "../../src/fs/project-fs.js";
import type { ToolContext } from "../../src/tools/types.js";

export const settings: Settings = parseSettings(DEFAULT_SETTINGS, "test");

export interface TempProject {
  /** 임시 폴더(프로젝트의 부모) */
  base: string;
  root: string;
  file: (rel: string) => string;
  ctx: () => ToolContext;
  cleanup: () => void;
}

/** base/project 에 파일을 만든다. base 에는 프로젝트 밖 파일을 둘 수 있다. */
export function tempProject(files: Record<string, string | Buffer> = {}, outside: Record<string, string> = {}): TempProject {
  const base = mkdtempSync(path.join(tmpdir(), "codeagent-proj-"));
  const root = path.join(base, "project");
  mkdirSync(root);
  const put = (dir: string, entries: Record<string, string | Buffer>): void => {
    for (const [rel, content] of Object.entries(entries)) {
      const abs = path.join(dir, ...rel.split("/"));
      if (rel.endsWith("/")) {
        mkdirSync(abs, { recursive: true });
        continue;
      }
      mkdirSync(path.dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
  };
  put(root, files);
  put(base, outside);
  return {
    base,
    root,
    file: (rel) => path.join(root, ...rel.split("/")),
    ctx: () => ({ fs: new ProjectFs(root, { files: settings.files }), settings }),
    cleanup: () => rmSync(base, { recursive: true, force: true }),
  };
}
