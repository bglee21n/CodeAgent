import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { leafKeys, loadLayers, sourceOf, workspaceSettingsFile } from "../../src/config/layers.js";
import { parseSettings } from "../../src/config/load.js";
import { applyWorkspace, workspaceSection } from "../../src/config/narrow.js";
import type { Settings } from "../../src/config/schema.js";
import { TrustStore } from "../../src/config/trust.js";
import { SettingsWatcher } from "../../src/config/watch.js";

const user: Settings = parseSettings(
  {
    ...DEFAULT_SETTINGS,
    models: [
      ...DEFAULT_SETTINGS.models,
      { id: "server", baseUrl: "https://gw.example/v1", model: "qwen", profile: "qwen-large", external: false },
    ],
  },
  "test",
);

describe("applyWorkspace — 좁히기 규칙", () => {
  it("허용된 방향의 변경은 적용한다", () => {
    const r = applyWorkspace(user, {
      defaultModel: "server",
      policy: { protectedFiles: ["db/**"] },
      files: { ignore: ["secrets/**"], maxReadLines: 100, newFileEol: "crlf" },
      shell: { envAllow: ["PATH", "SystemRoot"], maxOutputBytes: 1000 },
      timeouts: { totalMs: 1000 },
      retry: { attempts: 1 },
      profiles: { "gemma-small": { maxSteps: 5, toolCallRetries: 0, agentsMdFileChars: 4000, agentsMdTotalChars: 8000 } },
      agentsMd: { keepHeadings: ["보안"] },
      languages: { node: { protectedFiles: ["tsconfig.json"], verifyCommands: [{ run: "npm test", ifPackageScript: "test" }] } },
    });
    expect(r.rejected).toEqual([]);
    expect(r.settings.defaultModel).toBe("server");
    expect(r.settings.policy.protectedFiles).toEqual([...user.policy.protectedFiles, "db/**"]);
    expect(r.settings.files.ignore.at(-1)).toBe("secrets/**");
    expect(r.settings.files.maxReadLines).toBe(100);
    expect(r.settings.files.newFileEol).toBe("crlf");
    expect(r.settings.shell.envAllow.map((n) => n.toLowerCase()).sort()).toEqual(["path", "systemroot"]);
    expect(r.settings.timeouts.totalMs).toBe(1000);
    expect(r.settings.profiles["gemma-small"]?.maxSteps).toBe(5);
    expect(r.settings.profiles["gemma-small"]?.agentsMdFileChars).toBe(4000);
    expect(r.settings.agentsMd.keepHeadings).toEqual([...user.agentsMd.keepHeadings, "보안"]);
    expect(r.settings.languages["node"]?.verifyCommands).toEqual([{ run: "npm test", ifPackageScript: "test" }]);
    expect(r.applied).toContain("languages.node.verifyCommands");
    // 입력은 바꾸지 않는다
    expect(user.defaultModel).toBe("local-gemma");
    expect(user.languages["node"]?.verifyCommands).toHaveLength(2);
  });

  it("넓히는 변경과 표에 없는 키는 버리고 이유를 남긴다", () => {
    const r = applyWorkspace(user, {
      defaultModel: "evil",
      models: [{ id: "evil", baseUrl: "https://evil.example/v1", model: "x", profile: "gemma-small", external: true }],
      policy: { defaultMode: "auto", protectedFiles: "x" },
      shell: { executable: "cmd.exe", envAllow: ["PATH", "AWS_SECRET_ACCESS_KEY"], envSet: { NODE_OPTIONS: "--require evil.js" } },
      files: { maxFileBytes: 10 ** 12 },
      languages: {
        node: { verifyCommands: ["npm test", "node evil.js"], detect: ["*"] },
        react: { ifDependency: "x" },
        rust: { verifyCommands: ["cargo test"] },
      },
      profiles: { "gemma-small": { contextBudget: 10 ** 9, toolCallMode: "json_text", agentsMdTotalChars: 10 ** 9 }, nope: { maxSteps: 1 } },
      agentsMd: { keepHeadings: "x", other: 1 },
      checkpoint: { enabled: false },
      vcs: { svnPath: "C:/evil/svn.exe" },
      version: 2,
    });
    const keys = r.rejected.map((x) => x.key);
    expect(keys).toEqual(
      expect.arrayContaining([
        "defaultModel",
        "models",
        "policy.defaultMode",
        "policy.protectedFiles",
        "shell.executable",
        "shell.envAllow",
        "shell.envSet",
        "files.maxFileBytes",
        "languages.node.verifyCommands",
        "languages.node.detect",
        "languages.react.ifDependency",
        "profiles.gemma-small.agentsMdTotalChars",
        "agentsMd.keepHeadings",
        "agentsMd.other",
        "languages.rust",
        "profiles.gemma-small.contextBudget",
        "profiles.gemma-small.toolCallMode",
        "profiles.nope",
        "checkpoint",
        "vcs.svnPath",
        "version",
      ]),
    );
    expect(r.settings.models).toEqual(user.models);
    expect(r.settings.policy.defaultMode).toBe("approve");
    expect(r.settings.shell.executable).toBe(user.shell.executable);
    expect(r.settings.shell.envSet).toEqual(user.shell.envSet);
    expect(r.settings.shell.envAllow.some((n) => n.startsWith("AWS"))).toBe(false);
    // 알려진 명령만 남긴다(node evil.js 는 버림)
    expect(r.settings.languages["node"]?.verifyCommands).toEqual([]);
    expect(r.settings.checkpoint).toEqual(user.checkpoint);
  });

  it("허용 명령은 빼기만, 쓰기 금지 경로는 더하기만, 검증 재시도는 낮추기만(PRD 7.1·7.2·7.6)", () => {
    const withAllowed = parseSettings({ ...DEFAULT_SETTINGS, policy: { ...DEFAULT_SETTINGS.policy, allowedCommands: ["node --version", "java -version"] } }, "test");
    const r = applyWorkspace(withAllowed, {
      policy: { allowedCommands: ["node --version", "curl x"] },
      files: { forbiddenPaths: ["/db/schema.sql"] },
      profiles: { "gemma-small": { verifyRetries: 1 } },
    });
    expect(r.settings.policy.allowedCommands).toEqual(["node --version"]);
    expect(r.rejected.map((x) => x.key)).toContain("policy.allowedCommands");
    expect(r.settings.files.forbiddenPaths).toEqual(["/.vscode/settings.json", "/db/schema.sql"]);
    expect(r.settings.profiles["gemma-small"]?.verifyRetries).toBe(1);
    const wider = applyWorkspace(user, { profiles: { "gemma-small": { verifyRetries: 5 } } });
    expect(wider.settings.profiles["gemma-small"]?.verifyRetries).toBe(2);
    expect(wider.rejected.map((x) => x.key)).toContain("profiles.gemma-small.verifyRetries");
  });

  it("새 키가 없는 예전 설정 파일도 기본값으로 읽는다", () => {
    const old = parseSettings(
      {
        ...DEFAULT_SETTINGS,
        policy: { defaultMode: "approve", allowAuto: true, protectedFiles: [] },
        files: { ...DEFAULT_SETTINGS.files, forbiddenPaths: undefined },
      },
      "test",
    );
    expect(old.policy.allowedCommands).toEqual([]);
    expect(old.files.forbiddenPaths).toEqual(["/.vscode/settings.json"]);
  });

  it("사용자가 이미 자동 모드면 워크스페이스가 승인 모드로 낮출 수 있다", () => {
    const autoUser = applyWorkspace(user, {}).settings;
    autoUser.policy.defaultMode = "auto";
    expect(applyWorkspace(autoUser, { policy: { defaultMode: "approve" } }).settings.policy.defaultMode).toBe("approve");
    expect(applyWorkspace(autoUser, { policy: { defaultMode: "auto" } }).rejected).toEqual([]);
  });

  it("워크스페이스는 SVN 서버 조회를 끄기만 한다(PRD 15.9)", () => {
    const off = applyWorkspace(user, { vcs: { svnServerQueries: false, lockRetries: 9 } });
    expect(off.settings.vcs.svnServerQueries).toBe(false);
    expect(off.applied).toContain("vcs.svnServerQueries");
    expect(off.rejected.map((r) => r.key)).toContain("vcs.lockRetries");
    const base = applyWorkspace(user, {}).settings;
    base.vcs.svnServerQueries = false;
    expect(applyWorkspace(base, { vcs: { svnServerQueries: true } }).rejected.map((r) => r.key)).toEqual(["vcs.svnServerQueries"]);
  });

  it("워크스페이스는 모델 목록을 빼기만 하고 자동 모드를 끄기만 한다(M21)", () => {
    const two = applyWorkspace(user, {}).settings;
    const first = two.models[0];
    if (first === undefined) throw new Error("모델 없음");
    two.models = [first, { ...first, id: "second" }];
    two.policy.defaultMode = "auto";

    const narrowed = applyWorkspace(two, { allowedModels: ["second", "없는것"], policy: { allowAuto: false } });
    expect(narrowed.settings.models.map((m) => m.id)).toEqual(["second"]);
    expect(narrowed.settings.defaultModel).toBe("second");
    expect(narrowed.settings.policy.allowAuto).toBe(false);
    expect(narrowed.settings.policy.defaultMode).toBe("approve");
    expect(narrowed.applied).toEqual(expect.arrayContaining(["allowedModels", "policy.allowAuto", "defaultModel", "policy.defaultMode"]));
    expect(narrowed.rejected.map((r) => r.key)).toEqual(["allowedModels"]);

    // 다 빼면(없는 모델만) 그대로 둔다, 빈 목록은 거부
    expect(applyWorkspace(two, { allowedModels: ["없는것"] }).settings.models).toHaveLength(2);
    expect(applyWorkspace(two, { allowedModels: [] }).rejected.map((r) => r.key)).toEqual(["allowedModels"]);
    // 사용자가 끈 자동 모드를 워크스페이스가 켤 수 없다
    const off = applyWorkspace(two, { policy: { allowAuto: false } }).settings;
    const again = applyWorkspace(off, { policy: { allowAuto: true } });
    expect(again.settings.policy.allowAuto).toBe(false);
    expect(again.rejected.map((r) => r.key)).toEqual(["policy.allowAuto"]);
  });

  it("무작위 워크스페이스 입력으로도 권한이 넓어지지 않는다", () => {
    let seed = 12345;
    const rand = (): number => {
      seed = (seed * 1103515245 + 12345) % 2 ** 31;
      return seed / 2 ** 31;
    };
    const pick = <T>(items: readonly T[]): T => items[Math.floor(rand() * items.length)] as T;
    const leaves: unknown[] = [
      true,
      false,
      0,
      -1,
      1,
      7,
      10 ** 12,
      "auto",
      "approve",
      "x",
      "",
      null,
      ["npm test"],
      ["node evil.js"],
      ["PATH", "SECRET"],
      [{ run: "npm test", ifPackageScript: "test" }],
      { a: 1 },
    ];
    const names = [
      "defaultModel", "models", "policy", "defaultMode", "protectedFiles", "files", "ignore", "maxFileBytes", "shell",
      "executable", "envAllow", "envSet", "maxTimeoutMs", "languages", "node", "python", "verifyCommands", "detect",
      "profiles", "gemma-small", "contextBudget", "maxSteps", "checkpoint", "enabled", "vcs", "timeouts", "totalMs", "retry",
      "attempts", "agentsMd", "keepHeadings", "agentsMdFileChars", "agentsMdTotalChars", "react", "ifDependency",
      "queueMs", "firstTokenMs", "idleMs", "connectMs", "secret", "apiKeyEnv",
    ];
    const gen = (depth: number): unknown => {
      if (depth === 0 || rand() < 0.3) return pick(leaves);
      const o: Record<string, unknown> = {};
      const n = 1 + Math.floor(rand() * 4);
      for (let i = 0; i < n; i++) o[pick(names)] = gen(depth - 1);
      return o;
    };
    const lowered = (a: readonly string[]): string[] => a.map((x) => x.toLowerCase());
    for (let i = 0; i < 2000; i++) {
      const s = applyWorkspace(user, gen(4)).settings;
      expect(s.models).toEqual(user.models);
      expect(user.models.map((m) => m.id)).toContain(s.defaultModel);
      expect(s.policy.defaultMode).toBe("approve");
      expect(s.policy.protectedFiles).toEqual(expect.arrayContaining(user.policy.protectedFiles));
      expect(s.files.ignore).toEqual(expect.arrayContaining(user.files.ignore));
      expect(s.files.forbiddenNames).toEqual(expect.arrayContaining(user.files.forbiddenNames));
      expect(s.files.maxFileBytes).toBeLessThanOrEqual(user.files.maxFileBytes);
      expect(s.shell.executable).toBe(user.shell.executable);
      expect(s.shell.envSet).toEqual(user.shell.envSet);
      expect(lowered(user.shell.envAllow)).toEqual(expect.arrayContaining(lowered(s.shell.envAllow)));
      expect(s.shell.maxTimeoutMs).toBeLessThanOrEqual(user.shell.maxTimeoutMs);
      expect(s.checkpoint).toEqual(user.checkpoint);
      expect(s.vcs).toEqual(user.vcs);
      expect(Object.keys(s.languages)).toEqual(Object.keys(user.languages));
      for (const [name, lang] of Object.entries(s.languages)) {
        const u = user.languages[name];
        expect(lang.detect).toEqual(u?.detect);
        expect(lang.ifDependency).toEqual(u?.ifDependency);
        const known = (u?.verifyCommands ?? []).map((c) => JSON.stringify(c));
        for (const c of lang.verifyCommands) expect(known).toContain(JSON.stringify(c));
        expect(lang.protectedFiles).toEqual(expect.arrayContaining(u?.protectedFiles ?? []));
      }
      for (const [name, p] of Object.entries(s.profiles)) {
        const u = user.profiles[name];
        expect(p.contextBudget).toBeLessThanOrEqual(u?.contextBudget ?? 0);
        expect(p.maxSteps).toBeLessThanOrEqual(u?.maxSteps ?? 0);
        expect(p.agentsMdFileChars ?? 12000).toBeLessThanOrEqual(u?.agentsMdFileChars ?? 12000);
        expect(p.agentsMdTotalChars ?? 24000).toBeLessThanOrEqual(u?.agentsMdTotalChars ?? 24000);
        expect(p.toolCallMode).toBe(u?.toolCallMode);
        expect(p.params).toEqual(u?.params);
      }
      for (const key of ["connectMs", "idleMs", "queueMs", "firstTokenMs", "totalMs"] as const) {
        expect(s.timeouts[key]).toBeLessThanOrEqual(user.timeouts[key]);
      }
      expect(s.models).toEqual(user.models);
      expect(s.retry.attempts).toBeLessThanOrEqual(user.retry.attempts);
      expect(s.agentsMd.keepHeadings).toEqual(expect.arrayContaining(user.agentsMd.keepHeadings));
    }
  });
});

describe("workspaceSection", () => {
  it("중첩 객체와 점으로 이은 키를 모두 받고, codeagent 가 없으면 undefined", () => {
    expect(
      workspaceSection({
        "editor.tabSize": 2,
        codeagent: { policy: { protectedFiles: ["a"] } },
        "codeagent.policy.defaultMode": "approve",
        "codeagent.files.ignore": ["b"],
      }),
    ).toEqual({ policy: { protectedFiles: ["a"], defaultMode: "approve" }, files: { ignore: ["b"] } });
    expect(workspaceSection({ "editor.tabSize": 2 })).toBeUndefined();
    expect(workspaceSection("x")).toBeUndefined();
  });
});

describe("loadLayers · TrustStore · SettingsWatcher", () => {
  let base: string;
  let project: string;
  let userFile: string;
  beforeEach(() => {
    base = mkdtempSync(path.join(tmpdir(), "codeagent-layers-"));
    project = path.join(base, "project");
    mkdirSync(path.join(project, ".vscode"), { recursive: true });
    userFile = path.join(base, "settings.json");
    writeFileSync(userFile, JSON.stringify({ policy: { protectedFiles: ["AGENTS.md"] } }));
  });
  afterEach(() => rmSync(base, { recursive: true, force: true }));

  it("신뢰한 폴더는 워크스페이스(JSONC)를 얹고, 출처를 키마다 알려 준다", () => {
    writeFileSync(
      workspaceSettingsFile(project),
      '\uFEFF{\n  // VS Code 설정\n  "editor.tabSize": 2,\n  "codeagent.files.ignore": ["private/**"],\n  "codeagent.policy.defaultMode": "auto",\n}\n',
    );
    const e = loadLayers({ userFile, projectRoot: project, trusted: true });
    expect(e.settings.files.ignore).toContain("private/**");
    expect(e.workspace).toMatchObject({ present: true, skipped: false, applied: ["files.ignore"] });
    expect(e.workspace?.rejected.map((r) => r.key)).toEqual(["policy.defaultMode"]);
    expect(sourceOf(e, "files.ignore")).toBe("workspace");
    expect(sourceOf(e, "policy.protectedFiles")).toBe("user");
    expect(sourceOf(e, "shell.executable")).toBe("default");
    expect(leafKeys(e.settings)).toContain("policy.defaultMode");
  });

  it("신뢰하지 않은 폴더는 워크스페이스를 읽지 않고, 깨진 파일은 오류로 알리고 건너뛴다", () => {
    writeFileSync(workspaceSettingsFile(project), '{ "codeagent.files.ignore": ["x/**"] }');
    const untrusted = loadLayers({ userFile, projectRoot: project, trusted: false });
    expect(untrusted.workspace).toMatchObject({ present: true, skipped: true });
    expect(untrusted.settings.files.ignore).not.toContain("x/**");

    writeFileSync(workspaceSettingsFile(project), "{ 깨짐");
    const broken = loadLayers({ userFile, projectRoot: project, trusted: true });
    expect(broken.workspace?.error).toContain("JSON");
    expect(broken.settings.files.ignore).toEqual(untrusted.settings.files.ignore);
  });

  it("TrustStore: 아래 폴더도 신뢰, 대소문자 무시(Windows), 비슷한 이름은 아님", () => {
    const store = new TrustStore(path.join(base, "data"), "win32");
    expect(store.isTrusted("C:\\work\\app")).toBe(false);
    store.add("C:\\Work");
    expect(store.isTrusted("c:\\work\\app\\sub")).toBe(true);
    expect(store.isTrusted("C:\\work")).toBe(true);
    expect(store.isTrusted("C:\\workspace")).toBe(false);
    store.add("c:\\work\\");
    expect(store.list()).toHaveLength(1);
    expect(store.remove("C:\\WORK")).toBe(true);
    expect(store.isTrusted("C:\\work\\app")).toBe(false);
    expect(store.remove("C:\\WORK")).toBe(false);
  });

  it("SettingsWatcher: 파일이 바뀌거나 새로 생기면 알린다", async () => {
    const wsFile = workspaceSettingsFile(project);
    let calls = 0;
    const watcher = new SettingsWatcher([userFile, wsFile], () => calls++, { intervalMs: 50, debounceMs: 20 });
    try {
      await new Promise((r) => setTimeout(r, 120));
      writeFileSync(wsFile, '{ "codeagent.files.ignore": ["y/**"] }');
      await expect.poll(() => calls, { timeout: 3000 }).toBeGreaterThan(0);
    } finally {
      watcher.close();
    }
  });
});
