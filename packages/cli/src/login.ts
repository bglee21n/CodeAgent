/**
 * codeagent login · logout · queue (2단계 계획 M15).
 *
 * login 은 모델 연결의 secret 이름으로 토큰을 보관한다(Windows DPAPI, 사용자 데이터 폴더). 토큰은 화면에 보이지 않게
 * 받고, 설정 파일·로그·출력 어디에도 쓰지 않는다. queue 는 게이트웨이의 GET /v1/queue 를 보여 준다.
 */
import {
  ModelError,
  SecretError,
  SecretStore,
  SettingsError,
  agentDirs,
  createProvider,
  describeQueue,
  loadSettings,
  mcpSecretNames,
  registeredSecretNames,
  probeGateway,
  resolveModel,
  secretsDir,
  settingsFile,
  type ModelConnection,
  type ResolvedModel,
} from "@codeagent/core";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";

export const LOGIN_USAGE =
  "사용법: codeagent login [--model <id> | --tool <이름> | --secret <비밀값 이름>] | codeagent logout [--model <id> | --tool <이름> | --secret <비밀값 이름>]";
export const QUEUE_USAGE = "사용법: codeagent queue [--model <id>]";

/** 화면에 보이지 않게 한 줄을 받는다 */
export type SecretAsker = (prompt: string, signal?: AbortSignal) => Promise<string>;

export interface LoginDeps {
  askSecret: SecretAsker;
  /** 기본: 사용자 데이터 폴더의 보관소(Windows 는 DPAPI) */
  store?: SecretStore;
}

function resolveConnection(io: CliIo, modelId: string | undefined): ResolvedModel | undefined {
  try {
    const loaded = loadSettings(settingsFile(agentDirs()));
    return resolveModel(loaded.settings, modelId);
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return undefined;
  }
}

function secretName(io: CliIo, connection: ModelConnection): string | undefined {
  if (connection.secret !== undefined) return connection.secret;
  io.err(`모델 연결 ${connection.id} 에 "secret" 이 없습니다. 사용자 설정의 그 연결에 "secret": "${connection.id}" 를 넣은 뒤 다시 하세요.`);
  return undefined;
}

export async function loginCommand(command: "login" | "logout", args: readonly string[], io: CliIo, deps: LoginDeps): Promise<number> {
  const parsed = parseArgs(args, ["model", "tool", "secret"]);
  if (!parsed.ok || parsed.positionals.length > 0) {
    io.err(parsed.ok ? `모르는 인자: ${parsed.positionals.join(" ")}` : parsed.error);
    io.err(LOGIN_USAGE);
    return 2;
  }
  const toolName = parsed.values.get("tool");
  const secretArg = parsed.values.get("secret");
  if (toolName !== undefined || secretArg !== undefined) {
    if ([parsed.values.has("model"), toolName !== undefined, secretArg !== undefined].filter(Boolean).length > 1) {
      io.err("--model·--tool·--secret 은 하나만 씁니다");
      io.err(LOGIN_USAGE);
      return 2;
    }
    return toolLogin(command, toolName !== undefined ? { tool: toolName } : { secret: secretArg ?? "" }, io, deps);
  }
  const resolved = resolveConnection(io, parsed.values.get("model"));
  if (resolved === undefined) return 2;
  const { connection } = resolved;
  const name = secretName(io, connection);
  if (name === undefined) return 2;
  const store = deps.store ?? new SecretStore(secretsDir(agentDirs()));

  try {
    if (command === "logout") {
      io.out(store.remove(name) ? `토큰을 지웠습니다: ${name}` : `저장된 토큰이 없습니다: ${name}`);
      return 0;
    }
    io.out(`모델 연결 ${connection.id} (${connection.baseUrl}) 의 토큰을 넣으세요. 입력은 화면에 보이지 않습니다.`);
    const token = (await deps.askSecret("토큰: ", io.signal)).trim();
    if (token === "") {
      io.err("토큰을 받지 못했습니다(저장하지 않음)");
      return 1;
    }
    if (/\s/.test(token)) {
      io.err("토큰에 공백이 있습니다(저장하지 않음)");
      return 1;
    }
    store.set(name, token);
    io.out(`저장했습니다: ${name} (${process.platform === "win32" ? "Windows DPAPI, 현재 사용자만 풀 수 있음" : "파일 권한 0600"})`);
  } catch (error) {
    io.err(error instanceof SecretError ? error.message : String(error));
    return 1;
  }

  // 외부(상용) 공급자에는 확인 요청을 보내지 않는다 — 허용(M32)·처음 보낼 때 확인을 지난 첫 작업에서 확인된다
  if (connection.external) {
    io.out("외부 공급자 키는 여기서 확인하지 않습니다 — 첫 작업(또는 codeagent model check --model " + connection.id + ")에서 확인됩니다.");
    return 0;
  }
  // 저장한 토큰으로 게이트웨이에 한 번 물어 본다(모델은 부르지 않는다)
  return showQueue(io, resolved, { quietNotGateway: true });
}

/**
 * 등록 도구(http, 4단계 M25)·MCP 서버(secretEnv, M26)의 토큰. 설정이 실제로 쓰는 비밀값 이름으로만 보관한다
 * (확인 요청은 보내지 않는다).
 */
async function toolLogin(command: "login" | "logout", target: { tool: string } | { secret: string }, io: CliIo, deps: LoginDeps): Promise<number> {
  let name: string | undefined;
  let label: string;
  try {
    const settings = loadSettings(settingsFile(agentDirs())).settings;
    if ("secret" in target) {
      const used = [...registeredSecretNames(settings), ...mcpSecretNames(settings)];
      if (!used.includes(target.secret)) {
        io.err(`사용자 설정의 등록 도구·MCP 서버가 쓰지 않는 비밀값 이름입니다: ${target.secret}${used.length === 0 ? "" : ` (쓰는 이름: ${[...new Set(used)].join(", ")})`}`);
        return 2;
      }
      name = target.secret;
      label = `비밀값 ${name}`;
    } else {
      const tool = settings.tools.registered.find((t) => t.name === target.tool);
      if (tool === undefined) {
        io.err(`사용자 설정에 등록 도구 ${target.tool} 이(가) 없습니다`);
        return 2;
      }
      if (tool.run.kind !== "http" || tool.run.secret === undefined) {
        io.err(`등록 도구 ${target.tool} 은(는) 토큰을 쓰지 않습니다(run.kind 가 http 이고 run.secret 이 있어야 합니다)`);
        return 2;
      }
      name = tool.run.secret;
      label = `등록 도구 ${target.tool}`;
    }
  } catch (error) {
    io.err(error instanceof Error ? error.message : String(error));
    return 2;
  }
  const store = deps.store ?? new SecretStore(secretsDir(agentDirs()));
  try {
    if (command === "logout") {
      io.out(store.remove(name) ? `토큰을 지웠습니다: ${name}` : `저장된 토큰이 없습니다: ${name}`);
      return 0;
    }
    io.out(`${label} 의 토큰을 넣으세요. 입력은 화면에 보이지 않습니다.`);
    const token = (await deps.askSecret("토큰: ", io.signal)).trim();
    if (token === "") {
      io.err("토큰을 받지 못했습니다(저장하지 않음)");
      return 1;
    }
    if (/\s/.test(token)) {
      io.err("토큰에 공백이 있습니다(저장하지 않음)");
      return 1;
    }
    store.set(name, token);
    io.out(`저장했습니다: ${name}`);
    return 0;
  } catch (error) {
    io.err(error instanceof SecretError ? error.message : String(error));
    return 1;
  }
}

export async function queueCommand(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseArgs(args, ["model"]);
  if (!parsed.ok || parsed.positionals.length > 0) {
    io.err(parsed.ok ? `모르는 인자: ${parsed.positionals.join(" ")}` : parsed.error);
    io.err(QUEUE_USAGE);
    return 2;
  }
  const resolved = resolveConnection(io, parsed.values.get("model"));
  if (resolved === undefined) return 2;
  return showQueue(io, resolved, { quietNotGateway: false });
}

async function showQueue(io: CliIo, resolved: ResolvedModel, options: { quietNotGateway: boolean }): Promise<number> {
  let apiKey: string | undefined;
  try {
    const loaded = loadSettings(settingsFile(agentDirs()));
    apiKey = createProvider(resolved, loaded.settings).config.apiKey;
  } catch (error) {
    io.err(error instanceof SettingsError ? error.message : String(error));
    return 2;
  }
  try {
    const probe = await probeGateway(
      { baseUrl: resolved.connection.baseUrl, apiKey },
      io.signal === undefined ? {} : { signal: io.signal },
    );
    switch (probe.kind) {
      case "gateway":
        describeQueue(probe.status).forEach((line) => io.out(line));
        return 0;
      case "unauthorized":
        io.err(`토큰이 거부됐습니다(HTTP ${probe.httpStatus}): ${probe.message}`);
        io.err(`codeagent login --model ${resolved.connection.id} 로 토큰을 다시 넣으세요.`);
        return 1;
      case "not_gateway":
        if (options.quietNotGateway) return 0;
        io.err(`이 모델 연결은 게이트웨이가 아닙니다(${resolved.connection.baseUrl}/queue → HTTP ${probe.httpStatus}).`);
        return 1;
    }
  } catch (error) {
    io.err(error instanceof ModelError ? error.message : String(error));
    return 1;
  }
}
