/**
 * codeagent init (2단계 M13): AGENTS.md 가 없는 루트·서브 프로젝트에 초안을 만든다.
 * 쓰기는 에이전트와 같은 쓰기 도구·정책 게이트를 거친다 — AGENTS.md 는 보호 파일이라 diff 를 보여 주고 승인을 받는다.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  PolicyGate,
  ProjectFs,
  ProtectedFiles,
  SettingsError,
  TrustStore,
  agentDirs,
  detectSubprojects,
  draftAgentsMd,
  loadLayers,
  openVcs,
  projectDirs,
  settingsFile,
  writeFileTool,
  type AgentDirs,
  type ToolContext,
} from "@codeagent/core";
import { createCliApprover, type LineAsker } from "./approval.js";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";
import { ensureTrust, reportWorkspace, resolveProject } from "./run.js";

export const INIT_USAGE = [
  "사용법: codeagent init [--project <폴더>] [--dry-run]",
  "  AGENTS.md 가 없는 루트와 서브 프로젝트에 초안을 만든다(모델을 쓰지 않는다).",
  "  파일마다 내용을 보여 주고 승인을 받는다. --dry-run 은 초안만 보여 준다.",
  "  사용자 템플릿: <설정 폴더>\\templates\\<언어>.md (react·node·java-maven·java-gradle·php·python·nexacro·html·root)",
].join("\n");

export async function initCommand(args: readonly string[], io: CliIo, asker: LineAsker): Promise<number> {
  const parsed = parseArgs(args, ["project"], ["dry-run"]);
  if (!parsed.ok || parsed.positionals.length > 0) {
    if (!parsed.ok) io.err(parsed.error);
    io.err(INIT_USAGE);
    return 2;
  }
  const root = resolveProject(parsed.values.get("project"));
  if (root === undefined) {
    io.err(`폴더를 찾을 수 없습니다: ${parsed.values.get("project") ?? "."}`);
    return 2;
  }
  const dryRun = parsed.flags.has("dry-run");
  const dirs = agentDirs();
  const store = new TrustStore(dirs.dataDir);
  const trusted = dryRun ? store.isTrusted(root) : await ensureTrust(root, store, io, asker);
  if (!dryRun && !trusted) {
    io.err("신뢰하지 않은 폴더에는 쓰지 않습니다. --dry-run 으로 초안만 볼 수 있습니다.");
    return 1;
  }

  let settings;
  try {
    const loaded = loadLayers({ userFile: settingsFile(dirs), projectRoot: root, trusted });
    reportWorkspace(loaded, io);
    settings = loaded.settings;
  } catch (error) {
    io.err(error instanceof SettingsError ? error.message : String(error));
    return 2;
  }

  const fs = new ProjectFs(root, { files: settings.files });
  const vcs = openVcs(fs, settings).adapter;
  if (vcs !== undefined) {
    try {
      fs.addSearchExclude(await vcs.ignored());
    } catch {
      // 무시 목록 없이도 초안은 만든다
    }
  }
  const subprojects = detectSubprojects(fs, settings).subprojects;
  const drafts = draftAgentsMd(fs, settings, subprojects, { templatesDir: templatesDir(dirs) });
  markSuggested(dirs, root);
  if (drafts.length === 0) {
    io.out("루트와 모든 서브 프로젝트에 AGENTS.md 가 있습니다.");
    return 0;
  }

  if (dryRun) {
    for (const d of drafts) {
      io.out(`===== ${d.file} (템플릿 ${d.template}${d.templateFile === undefined ? "" : `: ${d.templateFile}`}) =====`);
      io.out(d.content.trimEnd());
      io.out("");
    }
    return 0;
  }

  const gate = new PolicyGate({
    mode: "approve",
    protectedFiles: ProtectedFiles.fromSettings(settings),
    approver: createCliApprover(io, asker),
  });
  const ctx: ToolContext = { fs, settings };
  const signal = io.signal ?? new AbortController().signal;
  const written: string[] = [];
  for (const d of drafts) {
    const input = { path: d.file, content: d.content };
    const classification = await writeFileTool.classify(input, ctx);
    io.out(`${d.file}: 템플릿 ${d.template}${d.templateFile === undefined ? "" : `(${d.templateFile})`}, 명령 ${d.commands.filter((c) => c.command !== "").length}개`);
    const auth = await gate.authorize(
      { tool: writeFileTool.name, input, classification, preview: () => writeFileTool.preview?.(input, ctx) ?? Promise.resolve(undefined) },
      signal,
    );
    if (!auth.allowed) {
      io.out(`  건너뜀: ${d.file}`);
      continue;
    }
    const result = await writeFileTool.run(input, ctx);
    if (!result.ok) {
      io.err(`  만들지 못했습니다: ${result.output}`);
      continue;
    }
    io.out(`  만듦: ${d.file}`);
    written.push(d.file);
  }
  io.out(`AGENTS.md ${written.length}개를 만들었습니다(초안 ${drafts.length}개).`);
  if (vcs?.kind === "svn" && written.length > 0) {
    io.out(`svn add 는 하지 않았습니다. 형상 관리에 넣으려면: svn add ${written.map((f) => `"${f}"`).join(" ")}`);
  }
  return 0;
}

export function templatesDir(dirs: AgentDirs): string {
  return path.join(dirs.configDir, "templates");
}

function suggestedMarker(dirs: AgentDirs, root: string): string {
  return path.join(projectDirs(dirs, root).root, "init-suggested");
}

function markSuggested(dirs: AgentDirs, root: string): void {
  try {
    const marker = suggestedMarker(dirs, root);
    mkdirSync(path.dirname(marker), { recursive: true });
    writeFileSync(marker, new Date().toISOString());
  } catch {
    // 권유 기록은 없어도 된다
  }
}

/** run 이 AGENTS.md 없는 폴더를 처음 열면 한 번 권한다(자동으로 만들지 않는다) */
export function suggestInit(dirs: AgentDirs, root: string, io: CliIo): void {
  if (existsSync(path.join(root, "AGENTS.md")) || existsSync(suggestedMarker(dirs, root))) return;
  io.out(`알림: 이 폴더에 AGENTS.md 가 없습니다. codeagent init --project "${root}" 로 초안을 만들 수 있습니다(한 번만 알립니다).`);
  markSuggested(dirs, root);
}
