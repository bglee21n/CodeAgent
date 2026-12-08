#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION, agentDirs, projectDirs, settingsFile } from "@codeagent/core";
import type { CliIo } from "./io.js";
import { MODEL_CHECK_USAGE, modelCheck } from "./model-check.js";

export type { CliIo } from "./io.js";

const USAGE = [
  "사용법: codeagent <명령> [옵션]",
  "",
  "명령:",
  "  paths [--project <폴더>]   설정·데이터 위치를 보여 준다",
  "  model check [옵션]         모델 연결·도구 호출을 실제 서버로 확인한다",
  "                             --model <id> --mode native|json_text|both --reasoning <강도>",
  "",
  "옵션:",
  "  -v, --version              버전",
  "  -h, --help                 도움말",
];

/** 종료 코드를 돌려준다. 0 성공, 1 확인 실패, 2 잘못된 사용. */
export async function run(argv: readonly string[], io: CliIo): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "-v" || command === "--version") {
    io.out(`codeagent ${VERSION}`);
    return 0;
  }
  if (command === undefined || command === "-h" || command === "--help") {
    USAGE.forEach((line) => io.out(line));
    return 0;
  }
  if (command === "paths") return paths(rest, io);
  if (command === "model") {
    if (rest[0] === "check") return modelCheck(rest.slice(1), io);
    io.err(MODEL_CHECK_USAGE);
    return 2;
  }
  io.err(`알 수 없는 명령: ${command}`);
  io.err("codeagent --help 로 명령을 확인하세요.");
  return 2;
}

function paths(args: readonly string[], io: CliIo): number {
  const dirs = agentDirs();
  io.out(`설정 파일: ${settingsFile(dirs)}`);
  io.out(`데이터 폴더: ${dirs.dataDir}`);
  if (args.length === 0) return 0;
  if (args[0] !== "--project" || args[1] === undefined || args.length > 2) {
    io.err("사용법: codeagent paths [--project <폴더>]");
    return 2;
  }
  let root: string;
  try {
    root = realpathSync.native(path.resolve(args[1]));
  } catch {
    io.err(`폴더를 찾을 수 없습니다: ${args[1]}`);
    return 2;
  }
  const project = projectDirs(dirs, root);
  io.out(`프로젝트 ID: ${project.id}`);
  io.out(`체크포인트: ${project.checkpoints}`);
  io.out(`로그: ${project.logs}`);
  return 0;
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  const controller = new AbortController();
  process.once("SIGINT", () => controller.abort());
  process.exitCode = await run(process.argv.slice(2), {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    signal: controller.signal,
  });
}
