/**
 * codeagent checkpoint list|diff|restore — 체크포인트 보기·되돌리기(1단계 계획 M5·M7).
 */
import {
  CheckpointStore,
  ProjectFs,
  SettingsError,
  agentDirs,
  findBundledGit,
  TrustStore,
  loadLayers,
  projectDirs,
  settingsFile,
} from "@codeagent/core";
import { parseAnswer, type LineAsker } from "./approval.js";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";
import { resolveProject } from "./run.js";

export const CHECKPOINT_USAGE = [
  "사용법:",
  "  codeagent checkpoint list [--project <폴더>] [--limit <n>]",
  "  codeagent checkpoint diff <id> [--project <폴더>]      체크포인트 → 지금 차이",
  "  codeagent checkpoint restore <id> [--project <폴더>] [--yes]",
].join("\n");

async function openStore(projectArg: string | undefined, io: CliIo): Promise<CheckpointStore | undefined> {
  const root = resolveProject(projectArg);
  if (root === undefined) {
    io.err(`폴더를 찾을 수 없습니다: ${projectArg ?? "."}`);
    return undefined;
  }
  const gitExe = findBundledGit();
  if (gitExe === undefined) {
    io.err("동봉 MinGit 을 찾지 못했습니다.");
    return undefined;
  }
  try {
    // run 과 같은 유효 설정(워크스페이스의 .agentignore·검색 제외가 체크포인트 대상과 같아야 한다)
    const dirs = agentDirs();
    const { settings } = loadLayers({ userFile: settingsFile(dirs), projectRoot: root, trusted: new TrustStore(dirs.dataDir).isTrusted(root) });
    const fs = new ProjectFs(root, { files: settings.files });
    return await CheckpointStore.open({
      fs,
      gitExe,
      gitDir: projectDirs(agentDirs(), fs.root).checkpoints,
      maxFileBytes: settings.checkpoint.maxFileBytes,
    });
  } catch (error) {
    io.err(error instanceof SettingsError ? error.message : String(error));
    return undefined;
  }
}

export async function checkpointCommand(args: readonly string[], io: CliIo, asker: LineAsker): Promise<number> {
  const [sub, ...rest] = args;
  const parsed = parseArgs(rest, ["project", "limit"], ["yes"]);
  if (!parsed.ok || sub === undefined) {
    if (!parsed.ok) io.err(parsed.error);
    io.err(CHECKPOINT_USAGE);
    return 2;
  }
  const store = await openStore(parsed.values.get("project"), io);
  if (store === undefined) return 2;

  if (sub === "list") {
    const limit = Number(parsed.values.get("limit") ?? "20");
    const list = await store.list(Number.isInteger(limit) && limit > 0 ? limit : 20);
    if (list.length === 0) io.out("체크포인트가 없습니다.");
    for (const c of list) io.out(`${c.id.slice(0, 8)}  ${c.time.toLocaleString("ko-KR")}  ${c.label.split("\n")[0] ?? ""}`);
    return 0;
  }

  const id = parsed.positionals[0];
  if (id === undefined) {
    io.err(CHECKPOINT_USAGE);
    return 2;
  }
  let target;
  try {
    target = await store.get(id);
  } catch {
    io.err(`체크포인트를 찾을 수 없습니다: ${id}`);
    return 1;
  }

  if (sub === "diff") {
    const diff = await store.diff(target.id);
    io.out(diff.trim() === "" ? "차이 없음" : diff.trimEnd());
    return 0;
  }

  if (sub === "restore") {
    io.out(`되돌릴 체크포인트: ${target.id.slice(0, 8)} — ${target.label.split("\n")[0] ?? ""}`);
    const stat = await store.diff(target.id, undefined, { stat: true });
    if (stat.trim() === "") {
      io.out("지금 상태와 같습니다. 되돌릴 것이 없습니다.");
      return 0;
    }
    io.out("체크포인트 뒤에 바뀐 파일(되돌리면 이 변경이 사라집니다):");
    stat.trimEnd().split("\n").forEach((l) => io.out(`  ${l}`));
    if (!parsed.flags.has("yes")) {
      const controller = new AbortController();
      const answer = parseAnswer(await asker.question("되돌릴까요? [y/N] ", { signal: io.signal ?? controller.signal }));
      if (!answer.approved) {
        io.out("취소했습니다.");
        return 1;
      }
    }
    const result = await store.restore(target.id);
    io.out(`되돌렸습니다: 다시 쓴 파일 ${result.written}개, 지운 파일 ${result.deleted.length}개`);
    io.out(`되돌리기 전 상태는 체크포인트 ${result.safety.id.slice(0, 8)} 로 남겼습니다.`);
    return 0;
  }

  io.err(CHECKPOINT_USAGE);
  return 2;
}
