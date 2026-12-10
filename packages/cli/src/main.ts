#!/usr/bin/env node
import { realpathSync } from "node:fs";
import path from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { VERSION, agentDirs, projectDirs, settingsFile } from "@codeagent/core";
import type { LineAsker } from "./approval.js";
import { CHECKPOINT_USAGE, checkpointCommand } from "./checkpoint.js";
import { configCommand, projectCommand, trustCommand } from "./config.js";
import { INIT_USAGE, initCommand } from "./init.js";
import { EVAL_USAGE, evalCommand } from "./eval.js";
import { verifyInstallCommand } from "./install.js";
import type { CliIo } from "./io.js";
import { LOGIN_USAGE, QUEUE_USAGE, loginCommand, queueCommand, type SecretAsker } from "./login.js";
import { MCP_USAGE, mcpCommand } from "./mcp.js";
import { NEXACRO_USAGE, nexacroCommand } from "./nexacro.js";
import { MODEL_POLICY_USAGE, modelPolicyCommand } from "./commercial.js";
import { MODEL_CHECK_USAGE, modelCheck } from "./model-check.js";
import { USAGE_USAGE, usageCommand } from "./usage.js";
import { BENCH_USAGE, benchCommand } from "./bench.js";
import { RUN_USAGE as RUN_HELP, runCommand } from "./run.js";
import { vscodeCommand } from "./vscode.js";

export type { CliIo } from "./io.js";

const USAGE = [
  "사용법: codeagent <명령> [옵션]",
  "",
  "명령:",
  "  run \"<지시>\" [옵션]           에이전트 작업 하나를 실행한다(codeagent run --help)",
  "  checkpoint list|diff|restore  체크포인트 보기·되돌리기",
  "  eval [옵션]                평가 과제를 일괄 실행한다(codeagent eval --help)",
  "  config show|validate       유효 설정과 출처(사용자·워크스페이스)를 보여 준다",
  "  trust list|add|remove      신뢰하는 폴더(신뢰하지 않으면 읽기 전용)",
  "  project [--project <폴더>]  서브 프로젝트 표(폴더·언어·검증 명령·AGENTS.md)",
  "  init [--project <폴더>]     AGENTS.md 초안 만들기(codeagent init --help)",
  "  verify-install [폴더]      반입 패키지의 파일 해시를 확인한다",
  "  vscode install [--force]   패키지의 VS Code 확장을 설치한다(없거나 이전 버전일 때만)",
  "  paths [--project <폴더>]   설정·데이터 위치를 보여 준다",
  "  login|logout [--model <id> | --tool <이름> | --secret <이름>] 모델 게이트웨이·등록 도구·MCP 토큰 보관·삭제(DPAPI)",
  "  queue [--model <id>]       게이트웨이 대기 순번(처리 중·대기·내 요청)",
  "  nexacro lint <파일·폴더…>   넥사크로 화면(.xfdl) 결정론적 검사(XML·id·바인딩·이벤트 함수)",
  "  nexacro index --docs <폴더> [--examples <폴더>]  넥사크로 문서·예제 검색 색인 만들기(사용자 데이터 폴더)",
  "  nexacro search \"<질의>\"     색인에서 찾기(상위 5 조각)",
  "  mcp list|test <id>         MCP 서버를 띄워 도구·등급을 보여 준다(도구는 부르지 않는다)",
  "  model enable|disable|allow|deny|list  상용(외부) 모델 허용 정책(codeagent model --help)",
  "  model add|remove|cost|limit  모델 등록·단가·월 한도(codeagent model --help)",
  "  usage [--month YYYY-MM]    모델 호출량·비용(이번 달)",
  "  bench context [옵션]       컨텍스트 길이별 첫 토큰·전체 시간·동시 사용(codeagent bench --help)",
  "  model check [옵션]         모델 연결·도구 호출을 실제 서버로 확인한다",
  "                             --model <id> --mode native|json_text|both --reasoning <강도> [--full]",
  "",
  "옵션:",
  "  -v, --version              버전",
  "  -h, --help                 도움말",
];

/** 종료 코드를 돌려준다. 0 성공, 1 확인 실패, 2 잘못된 사용. */
export interface MainDeps {
  /** 승인·확인 질문을 받는 곳(기본: 표준 입력) */
  asker?: LineAsker;
  /** 토큰처럼 화면에 보이면 안 되는 입력(기본: 받지 않음) */
  askSecret?: SecretAsker;
  /** 표준 입력이 터미널이다(규칙 후보처럼 사람이 답해야 하는 일만 한다) */
  interactive?: boolean;
}

const NO_INPUT: LineAsker = { question: () => Promise.resolve("") };

export async function run(argv: readonly string[], io: CliIo, deps: MainDeps = {}): Promise<number> {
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
  if (command === "run") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      io.out(RUN_HELP);
      return 0;
    }
    return runCommand(rest, io, { asker: deps.asker ?? NO_INPUT, ...(deps.interactive === true ? { interactive: true } : {}) });
  }
  if (command === "checkpoint") {
    if (rest.length === 0) {
      io.err(CHECKPOINT_USAGE);
      return 2;
    }
    return checkpointCommand(rest, io, deps.asker ?? NO_INPUT);
  }
  if (command === "verify-install") return verifyInstallCommand(rest, io);
  if (command === "vscode") return vscodeCommand(rest, io);
  if (command === "config") return configCommand(rest, io);
  if (command === "trust") return trustCommand(rest, io);
  if (command === "project") return projectCommand(rest, io);
  if (command === "init") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      io.out(INIT_USAGE);
      return 0;
    }
    return initCommand(rest, io, deps.asker ?? NO_INPUT);
  }
  if (command === "eval") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      io.out(EVAL_USAGE);
      return 0;
    }
    return evalCommand(rest, io);
  }
  if (command === "login" || command === "logout") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      io.out(LOGIN_USAGE);
      return 0;
    }
    return loginCommand(command, rest, io, { askSecret: deps.askSecret ?? (() => Promise.resolve("")) });
  }
  if (command === "queue") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      io.out(QUEUE_USAGE);
      return 0;
    }
    return queueCommand(rest, io);
  }
  if (command === "nexacro") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      io.out(NEXACRO_USAGE);
      return 0;
    }
    return nexacroCommand(rest, io);
  }
  if (command === "mcp") {
    if (rest[0] === undefined || rest[0] === "--help" || rest[0] === "-h") {
      io.out(MCP_USAGE);
      return rest[0] === undefined ? 2 : 0;
    }
    return mcpCommand(rest, io);
  }
  if (command === "bench") {
    if (rest[0] === undefined || rest[0] === "--help" || rest[0] === "-h") {
      if (rest[0] === undefined) io.err(BENCH_USAGE);
      else io.out(BENCH_USAGE);
      return rest[0] === undefined ? 2 : 0;
    }
    return benchCommand(rest, io);
  }
  if (command === "usage") {
    if (rest[0] === "--help" || rest[0] === "-h") {
      io.out(USAGE_USAGE);
      return 0;
    }
    return usageCommand(rest, io);
  }
  if (command === "model") {
    if (rest[0] === "check") return modelCheck(rest.slice(1), io);
    if (rest[0] === undefined || rest[0] === "--help" || rest[0] === "-h") {
      const usage = [MODEL_POLICY_USAGE, MODEL_CHECK_USAGE].join(String.fromCharCode(10));
      if (rest[0] === undefined) io.err(usage);
      else io.out(usage);
      return rest[0] === undefined ? 2 : 0;
    }
    return modelPolicyCommand(rest, io);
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

/** 처음 물을 때 표준 입력을 연다(묻지 않는 명령은 입력을 붙잡지 않는다) */
function stdinAsker(): { asker: LineAsker; close: () => void } {
  let rl: Interface | undefined;
  let closed = false;
  return {
    asker: {
      question: (query, options) => {
        // 입력이 끝났으면(파이프·비대화형) 빈 답 = 거절
        if (closed) return Promise.resolve("");
        if (rl === undefined) {
          rl = createInterface({ input: process.stdin, output: process.stdout });
          rl.on("close", () => {
            closed = true;
          });
        }
        const current = rl;
        return new Promise<string>((resolve, reject) => {
          const onClose = (): void => {
            process.stdout.write("\n(입력 없음 — 거절)\n");
            resolve("");
          };
          current.once("close", onClose);
          current.question(query, options).then(
            (answer) => {
              current.off("close", onClose);
              resolve(answer);
            },
            (error: unknown) => {
              current.off("close", onClose);
              if (closed) resolve("");
              else reject(error instanceof Error ? error : new Error(String(error)));
            },
          );
        });
      },
    },
    close: () => rl?.close(),
  };
}

/**
 * 화면에 보이지 않게 한 줄을 받는다. 터미널이면 원시 모드로 글자를 받아 메아리를 끄고,
 * 파이프면 첫 줄을 읽는다(codeagent login < token.txt). 받은 값은 어디에도 쓰지 않는다.
 */
function stdinSecret(prompt: string, signal?: AbortSignal): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    return new Promise((resolve) => {
      let text = "";
      stdin.setEncoding("utf8");
      const done = (): void => {
        stdin.off("data", onData);
        stdin.off("end", done);
        stdin.pause();
        resolve(text.split(/\r?\n/)[0] ?? "");
      };
      const onData = (chunk: string): void => {
        text += chunk;
        if (text.includes("\n")) done();
      };
      stdin.on("data", onData);
      stdin.once("end", done);
    });
  }
  return new Promise((resolve) => {
    process.stdout.write(prompt);
    let value = "";
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    const finish = (result: string): void => {
      stdin.off("data", onData);
      signal?.removeEventListener("abort", onAbort);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      resolve(result);
    };
    const onAbort = (): void => finish("");
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish(value);
        // Ctrl+C·Ctrl+D 는 취소
        if (ch === "\u0003" || ch === "\u0004") return finish("");
        if (ch === "\b" || ch === "\u007f") value = value.slice(0, -1);
        else if (ch >= " ") value += ch;
      }
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    stdin.on("data", onData);
  });
}

if (isEntryPoint()) {
  const controller = new AbortController();
  // 첫 Ctrl+C 는 작업 중지, 두 번째는 바로 끝낸다
  process.on("SIGINT", () => {
    if (controller.signal.aborted) process.exit(130);
    process.stderr.write("\n중지합니다… (한 번 더 누르면 바로 끝냅니다)\n");
    controller.abort();
  });
  const input = stdinAsker();
  try {
    process.exitCode = await run(
      process.argv.slice(2),
      {
        out: (line) => process.stdout.write(`${line}\n`),
        err: (line) => process.stderr.write(`${line}\n`),
        signal: controller.signal,
      },
      { asker: input.asker, askSecret: stdinSecret, interactive: process.stdin.isTTY === true },
    );
  } finally {
    input.close();
  }
}
