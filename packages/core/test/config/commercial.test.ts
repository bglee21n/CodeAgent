import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ExternalConsentStore,
  applyCommercialPolicy,
  assertCommercialEnabled,
  commercialAccess,
  projectAllowed,
  withAllowedProject,
  withoutAllowedProject,
} from "../../src/config/commercial.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { describeSettings } from "../../src/config/editor.js";
import { loadLayers } from "../../src/config/layers.js";
import { SettingsError, parseSettings } from "../../src/config/load.js";
import { applyWorkspace } from "../../src/config/narrow.js";
import type { Settings } from "../../src/config/schema.js";

const EXTERNAL = { id: "cloud", baseUrl: "https://api.example.com/v1", model: "big", profile: "qwen-large", external: true };

function settingsWith(commercial: { enabled: boolean; projects: string[] }, extra: Record<string, unknown> = {}): Settings {
  return parseSettings({ ...DEFAULT_SETTINGS, models: [...DEFAULT_SETTINGS.models, EXTERNAL], commercial, ...extra }, "test");
}

let home: string;
let project: string;

beforeEach(() => {
  home = mkdtempSync(path.join(tmpdir(), "codeagent-commercial-"));
  project = path.join(home, "repo");
  mkdirSync(project);
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

describe("상용 모델 허용 정책(M32) — 판정 표", () => {
  it("기본값은 꺼짐이고 외부 모델이 목록에서 빠진다", () => {
    const s = parseSettings({ ...DEFAULT_SETTINGS, models: [...DEFAULT_SETTINGS.models, EXTERNAL] }, "test");
    expect(s.commercial).toEqual({ enabled: false, projects: [] });
    const r = applyCommercialPolicy(s, { projectRoot: project, trusted: true });
    expect(r.blocked).toEqual(["cloud"]);
    expect(r.settings.models.map((m) => m.id)).not.toContain("cloud");
  });

  const cases: Array<{ name: string; enabled: boolean; allowed: boolean; trusted: boolean; withProject: boolean; reason?: string }> = [
    { name: "켜짐·허용·신뢰", enabled: true, allowed: true, trusted: true, withProject: true },
    { name: "꺼짐", enabled: false, allowed: true, trusted: true, withProject: true, reason: "disabled" },
    { name: "허용 목록에 없음", enabled: true, allowed: false, trusted: true, withProject: true, reason: "not_allowed" },
    { name: "신뢰하지 않은 폴더", enabled: true, allowed: true, trusted: false, withProject: true, reason: "untrusted" },
    { name: "프로젝트 밖", enabled: true, allowed: true, trusted: true, withProject: false, reason: "no_project" },
  ];
  for (const c of cases) {
    it(c.name, () => {
      const s = settingsWith({ enabled: c.enabled, projects: c.allowed ? [project] : [] });
      const ctx = { ...(c.withProject ? { projectRoot: project } : {}), trusted: c.trusted };
      const access = commercialAccess(s, ctx);
      const ids = applyCommercialPolicy(s, ctx).settings.models.map((m) => m.id);
      if (c.reason === undefined) {
        expect(access.allowed).toBe(true);
        expect(ids).toContain("cloud");
      } else {
        expect(access).toMatchObject({ allowed: false, reason: c.reason });
        expect(ids).not.toContain("cloud");
      }
    });
  }

  it("허용한 폴더의 하위 폴더도 허용, 이름이 겹치는 형제 폴더는 아니다", () => {
    expect(projectAllowed([project], path.join(project, "web"))).toBe(true);
    expect(projectAllowed([project], `${project}-other`)).toBe(false);
    if (process.platform === "win32") expect(projectAllowed([project.toUpperCase()], project)).toBe(true);
  });

  it("기본 모델이 빠지면 남은 첫 모델로, 사내 모델이 없으면 목록이 빈다", () => {
    const s = settingsWith({ enabled: false, projects: [] }, { defaultModel: "cloud" });
    expect(applyCommercialPolicy(s, { projectRoot: project, trusted: true }).settings.defaultModel).toBe(DEFAULT_SETTINGS.models[0].id);
    const only = parseSettings({ ...DEFAULT_SETTINGS, models: [EXTERNAL], defaultModel: "cloud" }, "test");
    expect(applyCommercialPolicy(only, { projectRoot: project, trusted: true }).settings.models).toEqual([]);
  });

  it("허용 목록 더하기·빼기는 같은 폴더를 겹치지 않고, 빼기는 그 폴더만", () => {
    const once = withAllowedProject([], project);
    expect(withAllowedProject(once, `${project}${path.sep}`)).toEqual(once);
    expect(withoutAllowedProject(once, project)).toEqual([]);
    expect(withoutAllowedProject([home], project)).toEqual([home]);
  });

  it("프로젝트 없는 명령(평가·model check)은 enabled 만 본다", () => {
    expect(() => assertCommercialEnabled(settingsWith({ enabled: false, projects: [] }), EXTERNAL, "평가")).toThrow(SettingsError);
    expect(() => assertCommercialEnabled(settingsWith({ enabled: true, projects: [] }), EXTERNAL, "평가")).not.toThrow();
    expect(() => assertCommercialEnabled(settingsWith({ enabled: false, projects: [] }), { id: "local", external: false }, "평가")).not.toThrow();
  });
});

describe("워크스페이스는 상용 모델을 끄기만 한다", () => {
  it("enabled=true·projects 는 거부, enabled=false 는 받는다", () => {
    const off = settingsWith({ enabled: false, projects: [] });
    const on = settingsWith({ enabled: true, projects: [project] });
    expect(applyWorkspace(off, { commercial: { enabled: true } }).rejected.map((r) => r.key)).toEqual(["commercial.enabled"]);
    const widened = applyWorkspace(on, { commercial: { projects: [home] } });
    expect(widened.rejected.map((r) => r.key)).toEqual(["commercial.projects"]);
    expect(widened.settings.commercial.projects).toEqual([project]);
    const narrowed = applyWorkspace(on, { commercial: { enabled: false } });
    expect(narrowed.settings.commercial.enabled).toBe(false);
    expect(narrowed.applied).toContain("commercial.enabled");
  });

  it("loadLayers: 사용자가 허용해도 워크스페이스가 끄면 외부 모델이 빠지고, 신뢰하지 않으면 빠진다", () => {
    const userFile = path.join(home, "settings.json");
    writeFileSync(userFile, JSON.stringify({ models: [...DEFAULT_SETTINGS.models, EXTERNAL], commercial: { enabled: true, projects: [project] } }));
    const allowed = loadLayers({ userFile, projectRoot: project, trusted: true });
    expect(allowed.settings.models.map((m) => m.id)).toContain("cloud");
    expect(allowed.commercial).toEqual({ blocked: [], access: { allowed: true } });

    expect(loadLayers({ userFile, projectRoot: project, trusted: false }).commercial?.blocked).toEqual(["cloud"]);

    mkdirSync(path.join(project, ".vscode"));
    writeFileSync(path.join(project, ".vscode", "settings.json"), JSON.stringify({ "codeagent.commercial.enabled": false }));
    const off = loadLayers({ userFile, projectRoot: project, trusted: true });
    expect(off.settings.models.map((m) => m.id)).not.toContain("cloud");
    expect(off.commercial?.access).toMatchObject({ allowed: false, reason: "disabled" });

    // AGENTS.md·워크스페이스로 켜려는 값은 버려진다(거부 기록)
    writeFileSync(path.join(project, ".vscode", "settings.json"), JSON.stringify({ codeagent: { commercial: { enabled: true, projects: [home] } } }));
    writeFileSync(userFile, JSON.stringify({ models: [...DEFAULT_SETTINGS.models, EXTERNAL] }));
    const tried = loadLayers({ userFile, projectRoot: project, trusted: true });
    expect(tried.workspace?.rejected.map((r) => r.key).sort()).toEqual(["commercial.enabled", "commercial.projects"]);
    expect(tried.settings.models.map((m) => m.id)).not.toContain("cloud");
  });

  it("설정 화면: commercial.enabled 는 워크스페이스에서 고칠 수 있고 projects 는 사용자 범위에만", () => {
    const userFile = path.join(home, "settings.json");
    writeFileSync(userFile, JSON.stringify({ commercial: { enabled: true, projects: [project] } }));
    const effective = loadLayers({ userFile, projectRoot: project, trusted: true });
    const fields = describeSettings({ effective, projectRoot: project, trusted: true });
    expect(fields.find((f) => f.key === "commercial.enabled")).toMatchObject({ source: "user", userEditable: true, workspaceEditable: true });
    expect(fields.find((f) => f.key === "commercial.projects")).toMatchObject({ source: "user", userEditable: true, workspaceEditable: false });
  });
});

describe("처음 보낼 때 확인 기록", () => {
  it("프로젝트 × 공급자(origin)로 남고, 같은 공급자의 다른 모델은 다시 묻지 않는다", () => {
    const store = new ExternalConsentStore(path.join(home, "data"));
    expect(store.has(project, EXTERNAL)).toBe(false);
    store.add(project, EXTERNAL);
    expect(store.has(project, { baseUrl: "https://api.example.com/v2" })).toBe(true);
    expect(store.has(project, { baseUrl: "https://other.example.com/v1" })).toBe(false);
    expect(store.has(path.join(home, "else"), EXTERNAL)).toBe(false);
    expect(store.removeProject(project)).toBe(1);
    expect(store.has(project, EXTERNAL)).toBe(false);
  });
});
