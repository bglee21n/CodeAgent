/**
 * codeagent config show|validate · codeagent trust add|remove|list (2단계 계획 M10) · codeagent project (M11).
 */
import path from "node:path";
import {
  ProjectFs,
  SettingsError,
  TrustStore,
  agentDirs,
  detectSubprojects,
  displayPath,
  leafKeys,
  loadLayers,
  openVcs,
  settingsFile,
  sourceOf,
  type EffectiveSettings,
} from "@codeagent/core";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";
import { reportWorkspace, resolveProject } from "./run.js";

export const CONFIG_USAGE = [
  "사용법:",
  "  codeagent config show [키 접두어] [--project <폴더>]   유효 설정과 값마다 출처(default·user·workspace)",
  "  codeagent config validate [--project <폴더>]           사용자·워크스페이스 설정 검사",
].join("\n");

export const TRUST_USAGE = [
  "사용법:",
  "  codeagent trust list",
  "  codeagent trust add [폴더]      폴더(와 그 아래)를 신뢰한다(기본: 현재 폴더)",
  "  codeagent trust remove [폴더]",
].join("\n");

export const PROJECT_USAGE = [
  "사용법:",
  "  codeagent project [--project <폴더>]   서브 프로젝트 표(폴더·언어·검증 명령·AGENTS.md)",
].join("\n");

const LABEL = { default: "기본값", user: "사용자", workspace: "워크스페이스" } as const;

function valueAt(settings: unknown, key: string): unknown {
  return key.split(".").reduce<unknown>((v, k) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[k] : undefined), settings);
}

function load(projectArg: string | undefined, io: CliIo): { effective: EffectiveSettings; trusted: boolean } | undefined {
  const dirs = agentDirs();
  let root: string | undefined;
  if (projectArg !== undefined) {
    root = resolveProject(projectArg);
    if (root === undefined) {
      io.err(`폴더를 찾을 수 없습니다: ${projectArg}`);
      return undefined;
    }
  }
  const trusted = root === undefined ? true : new TrustStore(dirs.dataDir).isTrusted(root);
  try {
    return { effective: loadLayers({ userFile: settingsFile(dirs), ...(root === undefined ? {} : { projectRoot: root }), trusted }), trusted };
  } catch (error) {
    io.err(error instanceof SettingsError ? error.message : String(error));
    return undefined;
  }
}

function describeFiles(effective: EffectiveSettings, trusted: boolean, io: CliIo): void {
  io.out(`사용자 설정: ${effective.userFile}${effective.userPresent ? "" : " (없음 — 기본값)"}`);
  const ws = effective.workspace;
  if (ws !== undefined) {
    const state = ws.error !== undefined ? "오류" : !ws.present ? "codeagent 설정 없음" : ws.skipped ? "읽지 않음(신뢰하지 않은 폴더)" : "적용";
    io.out(`워크스페이스 설정: ${ws.file} (${state})`);
    io.out(`폴더 신뢰: ${trusted ? "신뢰함" : "신뢰하지 않음 — 읽기 전용"}`);
  }
}

export function configCommand(args: readonly string[], io: CliIo): number {
  const [sub, ...rest] = args;
  const parsed = parseArgs(rest, ["project"]);
  if (!parsed.ok || (sub !== "show" && sub !== "validate")) {
    if (!parsed.ok) io.err(parsed.error);
    io.err(CONFIG_USAGE);
    return 2;
  }
  const loaded = load(parsed.values.get("project"), io);
  if (loaded === undefined) return 1;
  const { effective, trusted } = loaded;

  if (sub === "validate") {
    describeFiles(effective, trusted, io);
    reportWorkspace(effective, io);
    const ws = effective.workspace;
    const problems = (ws?.rejected.length ?? 0) + (ws?.error === undefined ? 0 : 1);
    io.out(problems === 0 ? "이상 없음" : `문제 ${problems}건`);
    return problems === 0 ? 0 : 1;
  }

  const prefix = parsed.positionals[0];
  describeFiles(effective, trusted, io);
  io.out("");
  const keys = leafKeys(effective.settings).filter((k) => prefix === undefined || k === prefix || k.startsWith(`${prefix}.`));
  if (keys.length === 0) {
    io.err(`그런 설정이 없습니다: ${prefix ?? ""}`);
    return 2;
  }
  for (const key of keys) {
    io.out(`${key} = ${JSON.stringify(valueAt(effective.settings, key))}  [${LABEL[sourceOf(effective, key)]}]`);
  }
  if (effective.workspace !== undefined && effective.workspace.rejected.length > 0) {
    io.out("");
    reportWorkspace(effective, io);
  }
  return 0;
}

export function trustCommand(args: readonly string[], io: CliIo): number {
  const [sub, folderArg] = args;
  const store = new TrustStore(agentDirs().dataDir);
  if (sub === "list" && folderArg === undefined) {
    const folders = store.list();
    if (folders.length === 0) io.out("신뢰하는 폴더가 없습니다.");
    for (const f of folders) io.out(f);
    return 0;
  }
  if ((sub === "add" || sub === "remove") && args.length <= 2) {
    const folder = sub === "add" ? resolveProject(folderArg) : path.resolve(folderArg ?? ".");
    if (folder === undefined) {
      io.err(`폴더를 찾을 수 없습니다: ${folderArg ?? "."}`);
      return 2;
    }
    if (sub === "add") {
      store.add(folder);
      io.out(`신뢰합니다: ${folder}`);
      return 0;
    }
    if (store.remove(folder)) {
      io.out(`신뢰를 거뒀습니다: ${folder}`);
      return 0;
    }
    io.err(`목록에 없는 폴더입니다: ${folder}`);
    return 1;
  }
  io.err(TRUST_USAGE);
  return 2;
}

export async function projectCommand(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseArgs(args, ["project"]);
  if (!parsed.ok || parsed.positionals.length > 0) {
    if (!parsed.ok) io.err(parsed.error);
    io.err(PROJECT_USAGE);
    return 2;
  }
  const loaded = load(parsed.values.get("project") ?? ".", io);
  if (loaded === undefined) return 1;
  const settings = loaded.effective.settings;
  const fs = new ProjectFs(resolveProject(parsed.values.get("project") ?? ".") ?? ".", { files: settings.files });
  // 에이전트와 같은 검색 제외(형상 관리의 무시 목록 포함)로 걷는다
  const vcs = openVcs(fs, settings).adapter;
  if (vcs !== undefined) {
    try {
      fs.addSearchExclude(await vcs.ignored());
    } catch {
      // 무시 목록을 못 읽어도 표는 보여 준다
    }
  }
  const result = detectSubprojects(fs, settings);
  io.out(`프로젝트: ${fs.root}`);
  io.out(`파일 ${result.files}개를 ${Math.round(result.durationMs)}ms 에 걸었습니다.`);
  if (result.subprojects.length === 0) {
    io.out("서브 프로젝트가 없습니다(언어 프로필 마커가 없음).");
    return 0;
  }
  io.out("");
  const rows = result.subprojects.map((sp) => [
    displayPath(sp.path),
    sp.languages.join(", "),
    sp.verifyCommands.join(" / ") || "(없음)",
    sp.agentsMd ? "있음" : "-",
  ]);
  const header = ["폴더", "언어", "검증 명령", "AGENTS.md"];
  const widths = header.map((h, i) => Math.max(width(h), ...rows.map((r) => width(r[i] ?? ""))));
  const line = (cells: string[]): string =>
    cells.map((c, i) => c + " ".repeat(Math.max(0, (widths[i] ?? 0) - width(c)))).join("  ").trimEnd();
  io.out(line(header));
  for (const row of rows) io.out(line(row));
  return 0;
}

const WIDE = /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe4f\uff00-\uff60\uffe0-\uffe6]/u;

/** 터미널 폭(한글 등 넓은 글자는 2칸) */
function width(text: string): number {
  let n = 0;
  for (const ch of text) n += WIDE.test(ch) ? 2 : 1;
  return n;
}
