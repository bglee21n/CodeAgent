#!/usr/bin/env node
/**
 * codeagent-gateway: 게이트웨이 실행과 토큰 관리(2단계 M14).
 */
import { realpathSync, writeFileSync, existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { TokenStore } from "./auth.js";
import { ConfigError, EXAMPLE_CONFIG, isLoopbackHost, loadConfig } from "./config.js";
import { startGateway } from "./server.js";

export interface GatewayIo {
  out(line: string): void;
  err(line: string): void;
}

export const GATEWAY_USAGE = [
  "사용법:",
  "  codeagent-gateway serve [--config <gateway.json>]        게이트웨이를 실행한다(Ctrl+C 로 멈춤)",
  "  codeagent-gateway token add <사용자> [--config …]         토큰을 만든다(한 번만 보여 준다, 이전 토큰은 폐기)",
  "  codeagent-gateway token list [--config …]",
  "  codeagent-gateway token revoke <사용자> [--config …]      재시작 없이 바로 막힌다",
  "  codeagent-gateway config example [<파일>]                설정 예시를 쓴다(파일이 없을 때만)",
  "  codeagent-gateway config check [--config …]              설정을 검사한다",
  "",
  "--config 를 생략하면 환경변수 CODEAGENT_GATEWAY_CONFIG, 그것도 없으면 현재 폴더의 gateway.json",
].join("\n");

function takeConfig(args: string[]): { file: string; rest: string[] } {
  const rest: string[] = [];
  let file = process.env["CODEAGENT_GATEWAY_CONFIG"] ?? "gateway.json";
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--config") {
      const v = args[i + 1];
      if (v === undefined) throw new ConfigError("--config 뒤에 파일이 없습니다");
      file = v;
      i++;
    } else rest.push(a);
  }
  return { file: path.resolve(file), rest };
}

/** serve 는 멈출 때까지 돌아오지 않는다(signal 로 멈춘다) */
export async function gatewayMain(argv: readonly string[], io: GatewayIo, signal?: AbortSignal): Promise<number> {
  const [command, ...args] = argv;
  try {
    if (command === undefined || command === "-h" || command === "--help") {
      io.out(GATEWAY_USAGE);
      return command === undefined ? 2 : 0;
    }
    if (command === "config" && args[0] === "example") {
      const target = path.resolve(args[1] ?? "gateway.json");
      if (existsSync(target)) {
        io.err(`이미 있는 파일입니다: ${target}`);
        return 1;
      }
      writeFileSync(target, `${JSON.stringify(EXAMPLE_CONFIG, null, 2)}\n`, "utf8");
      io.out(`설정 예시를 썼습니다: ${target}`);
      return 0;
    }
    const { file, rest } = takeConfig(args);
    if (command === "config" && rest[0] === "check" && rest.length === 1) {
      const loaded = loadConfig(file);
      io.out(`설정: ${loaded.file}`);
      io.out(`  상류: ${loaded.config.upstream.baseUrl}, 동시 처리 ${loaded.config.concurrency}, 대기 상한 ${loaded.config.maxQueue}`);
      io.out(`  토큰 파일: ${loaded.tokensFile}, 로그: ${loaded.logDir}, TLS: ${loaded.tls === undefined ? "없음(프록시 뒤 http)" : "직접 https"}`);
      return 0;
    }
    if (command === "token") {
      const [sub, user] = rest;
      const valid = (sub === "list" && rest.length === 1) || ((sub === "add" || sub === "revoke") && rest.length === 2);
      if (!valid) {
        io.err(GATEWAY_USAGE);
        return 2;
      }
      const loaded = loadConfig(file);
      const store = new TokenStore(loaded.tokensFile);
      if (sub === "add" && user !== undefined && rest.length === 2) {
        const token = store.add(user);
        io.out(`사용자 ${user} 의 토큰(지금 한 번만 보여 줍니다. 사용자에게 안전하게 전달하세요):`);
        io.out(token);
        return 0;
      }
      if (sub === "list" && rest.length === 1) {
        const users = store.list();
        if (users.length === 0) io.out("발급한 토큰이 없습니다.");
        for (const u of users) io.out(`${u.user}  ${u.created}`);
        return 0;
      }
      if (sub === "revoke" && user !== undefined && rest.length === 2) {
        if (!store.revoke(user)) {
          io.err(`토큰이 없는 사용자입니다: ${user}`);
          return 1;
        }
        io.out(`폐기했습니다: ${user}`);
        return 0;
      }
      io.err(GATEWAY_USAGE);
      return 2;
    }
    if (command === "serve" && rest.length === 0) {
      const loaded = loadConfig(file);
      const gateway = await startGateway(loaded);
      io.out(`게이트웨이 실행: ${gateway.url} → ${loaded.config.upstream.baseUrl} (동시 처리 ${loaded.config.concurrency})`);
      if (loaded.tls === undefined && !isLoopbackHost(loaded.config.listen.host)) {
        io.out("알림: TLS 없이 사내망 주소로 열었습니다(trustedProxies 의 프록시가 TLS 를 끝낸다는 전제). 방화벽으로 프록시에서 온 접속만 받게 하세요.");
      }
      if (gateway.tokens.list().length === 0) io.out("알림: 발급한 토큰이 없습니다. codeagent-gateway token add <사용자>");
      await new Promise<void>((resolve) => {
        if (signal?.aborted === true) resolve();
        signal?.addEventListener("abort", () => resolve(), { once: true });
      });
      await gateway.close();
      io.out("게이트웨이를 멈췄습니다.");
      return 0;
    }
    io.err(GATEWAY_USAGE);
    return 2;
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return pathToFileURL(realpathSync(entry)).href === import.meta.url;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const ac = new AbortController();
  process.once("SIGINT", () => ac.abort());
  process.once("SIGTERM", () => ac.abort());
  const code = await gatewayMain(process.argv.slice(2), { out: (l) => console.log(l), err: (l) => console.error(l) }, ac.signal);
  process.exitCode = code;
}
