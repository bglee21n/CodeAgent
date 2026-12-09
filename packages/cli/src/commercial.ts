/**
 * codeagent model enable|disable|allow|deny|list — 상용(외부) 모델 허용 정책(5단계 M32).
 * 사용자 설정 파일(commercial.*)만 고친다. 판정은 코어(config/commercial.ts)가 한다 — 여기서 새 규칙을 만들지 않는다.
 */
import {
  MODEL_APIS,
  ExternalConsentStore,
  SecretStore,
  secretsDir,
  addModelConnection,
  formatCost,
  isModelApi,
  parseModelCost,
  setModelCost,
  removeModelConnection,
  SettingsError,
  agentDirs,
  loadSettings,
  projectAllowed,
  settingsFile,
  withAllowedProject,
  withoutAllowedProject,
  writeUserSetting,
  type ExternalConsentHandler,
  type ModelCost,
} from "@codeagent/core";
import type { LineAsker } from "./approval.js";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";
import { resolveProject } from "./run.js";

export const MODEL_POLICY_USAGE = [
  "사용법: codeagent model <명령>",
  "  enable                 상용(외부) 모델을 켠다 — 인터넷이 되는 PC 에서만(망분리 PC 에서는 켜지 않는다)",
  "  disable                상용 모델을 끈다(허용 목록은 남는다)",
  "  allow [<폴더>]         이 프로젝트(기본: 현재 폴더)에서 상용 모델을 고를 수 있게 한다",
  "  deny [<폴더>]          허용을 거두고 처음 보낼 때 받은 확인도 지운다",
  "  list                   켜짐·허용 프로젝트·외부 모델·확인 기록",
  "  add <id> --api openai|anthropic --base-url <주소> --model <이름>",
  "      [--profile <프로필>] [--label <이름>] [--key-env <환경변수> | --no-key] [--internal] [--cost \"<입력> <출력> [<캐시>] <통화>\"]",
  "                         모델 연결 등록(사용자 설정). 기본은 외부(상용) 공급자, 키는 codeagent login --model <id>",
  "  remove <id>            모델 연결 삭제(DPAPI 에 보관한 그 연결의 키도 지운다)",
  "  cost <id> <입력> <출력> [<캐시 입력>] <통화> | cost <id> off",
  "                         1M 토큰당 단가(예: cost claude 3 15 0.3 USD). 호출량·비용 표시와 월 한도가 쓴다",
  "  limit <금액> <통화> | limit off",
  "                         이번 달 외부 모델 비용 한도 — 닿으면 외부 모델로 시작하지 않고 작업 중이면 멈춘다",
  "  route plan <id> | route off",
  "                         계획 호출만 이 모델로(예: 상용으로 계획, 로컬로 실행). 허용이 없으면 작업 모델로 계획하고 알린다",
  "  check [옵션]           모델 연결·도구 호출 확인(codeagent model check --help)",
].join("\n");

function describeCost(c: ModelCost): string {
  return `1M 토큰당 입력 ${c.inputPer1M}${c.cachedInputPer1M === undefined ? "" : `(캐시 ${c.cachedInputPer1M})`} · 출력 ${c.outputPer1M} ${c.currency}`;
}

function fail(io: CliIo, error: unknown): number {
  io.err(error instanceof SettingsError ? error.message : error instanceof Error ? error.message : String(error));
  return 1;
}

export function modelPolicyCommand(args: readonly string[], io: CliIo): number {
  const [sub, ...rest] = args;
  const file = settingsFile(agentDirs());
  try {
    switch (sub) {
      case "enable":
      case "disable": {
        if (rest.length > 0) break;
        writeUserSetting(file, "commercial.enabled", sub === "enable");
        io.out(sub === "enable" ? "상용 모델을 켰습니다. 프로젝트마다 codeagent model allow 로 허용해야 고를 수 있습니다." : "상용 모델을 껐습니다.");
        return 0;
      }
      case "allow":
      case "deny": {
        if (rest.length > 1) break;
        const root = resolveProject(rest[0]);
        if (root === undefined) {
          io.err(`폴더를 찾을 수 없습니다: ${rest[0] ?? "."}`);
          return 2;
        }
        const settings = loadSettings(file).settings;
        if (sub === "allow") {
          writeUserSetting(file, "commercial.projects", withAllowedProject(settings.commercial.projects, root));
          io.out(`허용했습니다: ${root}`);
          if (!settings.commercial.enabled) io.out("  상용 모델이 꺼져 있습니다 — codeagent model enable 로 켜야 고를 수 있습니다.");
          io.out("  처음 외부로 보낼 때 한 번 더 묻습니다.");
          return 0;
        }
        const next = withoutAllowedProject(settings.commercial.projects, root);
        const removed = new ExternalConsentStore(agentDirs().dataDir).removeProject(root);
        const note = removed > 0 ? ` (처음 보낼 때 확인 기록 ${removed}건 삭제)` : "";
        if (next.length !== settings.commercial.projects.length) {
          writeUserSetting(file, "commercial.projects", next);
          io.out(`허용을 거뒀습니다: ${root}${note}`);
        } else {
          io.out(`허용 목록에 없는 폴더입니다: ${root}${note}`);
        }
        // 상위 폴더 허용은 그대로 남는다 — 알린다
        if (projectAllowed(next, root)) io.out("  상위 폴더가 허용 목록에 있어 이 폴더는 여전히 허용됩니다 — codeagent model list 로 확인하세요.");
        return 0;
      }
      case "add":
        return addModel(rest, file, io);
      case "cost": {
        const [id, ...words] = rest;
        if (id === undefined || words.length === 0) break;
        if (words.length === 1 && words[0] === "off") {
          setModelCost(file, id, undefined);
          io.out(`${id} 의 단가를 지웠습니다(토큰 수만 셉니다)`);
          return 0;
        }
        const cost = parseModelCost(words);
        if (cost === undefined) break;
        setModelCost(file, id, cost);
        io.out(`${id} 단가: ${describeCost(cost)}`);
        return 0;
      }
      case "route": {
        if (rest.length === 1 && rest[0] === "off") {
          writeUserSetting(file, "routing.plan", undefined);
          io.out("계획 모델을 지웠습니다(작업 모델로 계획합니다)");
          return 0;
        }
        if (rest.length !== 2 || rest[0] !== "plan" || rest[1] === undefined) break;
        writeUserSetting(file, "routing.plan", rest[1]);
        const m = loadSettings(file).settings.models.find((x) => x.id === rest[1]);
        io.out(`계획 모델: ${rest[1]}${m?.external === true ? " (외부 — 계획 호출에도 AGENTS.md·파일 목록이 실립니다. 허용·처음 보낼 때 확인·월 한도를 지납니다)" : ""}`);
        io.out("  계획을 세우지 않는 작업(--no-plan)과 작업 모델이 같은 경우에는 쓰지 않습니다.");
        return 0;
      }
      case "limit": {
        if (rest.length === 1 && rest[0] === "off") {
          writeUserSetting(file, "commercial.monthlyLimit", undefined);
          io.out("월 한도를 지웠습니다");
          return 0;
        }
        const amount = Number(rest[0]);
        const currency = rest[1];
        if (rest.length !== 2 || !Number.isFinite(amount) || amount <= 0 || currency === undefined) break;
        writeUserSetting(file, "commercial.monthlyLimit", { currency, amount });
        io.out(`월 한도: ${formatCost(amount, currency)} — 이번 달 외부 모델 비용이 닿으면 막습니다(codeagent usage 로 확인)`);
        const settings = loadSettings(file).settings;
        const uncounted = settings.models.filter((m) => m.external && m.cost?.currency !== currency).map((m) => m.id);
        if (uncounted.length > 0) io.out(`  단가가 없거나 통화가 달라 셀 수 없는 외부 모델은 막힙니다: ${uncounted.join(", ")} (codeagent model cost <id> …)`);
        return 0;
      }
      case "remove": {
        if (rest.length !== 1 || rest[0] === undefined) break;
        const id = rest[0];
        const before = loadSettings(file).settings.defaultModel;
        const r = removeModelConnection(file, id);
        io.out(`모델 연결을 지웠습니다: ${r.removed.id} (${r.removed.model} @ ${r.removed.baseUrl})`);
        if (r.defaultModel !== before) io.out(`  기본 모델을 ${r.defaultModel} 로 바꿨습니다`);
        // 보관한 키도 지운다(다른 연결이 같은 이름을 쓰면 남긴다)
        const secret = r.removed.secret;
        if (secret !== undefined && !loadSettings(file).settings.models.some((m) => m.secret === secret)) {
          if (new SecretStore(secretsDir(agentDirs())).remove(secret)) io.out(`  보관한 키(${secret})도 지웠습니다`);
        }
        return 0;
      }
      case "list": {
        if (rest.length > 0) break;
        const settings = loadSettings(file).settings;
        io.out(`상용 모델: ${settings.commercial.enabled ? "켜짐" : "꺼짐"}`);
        io.out("허용 프로젝트:");
        if (settings.commercial.projects.length === 0) io.out("  (없음)");
        for (const p of settings.commercial.projects) io.out(`  ${p}`);
        const external = settings.models.filter((m) => m.external);
        io.out("외부 모델:");
        if (external.length === 0) io.out("  (없음 — 설정의 models 에 external: true 인 연결이 없습니다)");
        for (const m of external) io.out(`  ${m.id} — ${m.model} @ ${m.baseUrl}${m.cost === undefined ? " (단가 없음)" : ` · ${describeCost(m.cost)}`}`);
        const limit = settings.commercial.monthlyLimit;
        io.out(`월 한도: ${limit === undefined ? "없음" : formatCost(limit.amount, limit.currency)}`);
        io.out(`계획 모델: ${settings.routing.plan ?? "없음(작업 모델로 계획)"}`);
        const consents = new ExternalConsentStore(agentDirs().dataDir).list();
        io.out("처음 보낼 때 확인한 기록:");
        if (consents.length === 0) io.out("  (없음)");
        for (const c of consents) io.out(`  ${c.project} → ${c.provider} (${c.at})`);
        return 0;
      }
      default:
        break;
    }
  } catch (error) {
    return fail(io, error);
  }
  io.err(MODEL_POLICY_USAGE);
  return 2;
}

function addModel(args: readonly string[], file: string, io: CliIo): number {
  const parsed = parseArgs(args, ["api", "base-url", "model", "profile", "label", "key-env", "cost"], ["internal", "no-key"]);
  if (!parsed.ok || parsed.positionals.length !== 1) {
    io.err(parsed.ok ? "모델 id 하나가 필요합니다" : parsed.error);
    io.err(MODEL_POLICY_USAGE);
    return 2;
  }
  const api = parsed.values.get("api") ?? "openai";
  const baseUrl = parsed.values.get("base-url");
  const model = parsed.values.get("model");
  if (!isModelApi(api) || baseUrl === undefined || model === undefined) {
    io.err(`--api(${MODEL_APIS.join("|")})·--base-url·--model 이 필요합니다`);
    return 2;
  }
  const profile = parsed.values.get("profile");
  const label = parsed.values.get("label");
  const keyEnv = parsed.values.get("key-env");
  const costText = parsed.values.get("cost");
  const cost = costText === undefined ? undefined : parseModelCost(costText.trim().split(/\s+/));
  if (costText !== undefined && cost === undefined) {
    io.err("--cost 형식: \"<입력> <출력> [<캐시 입력>] <통화>\" (1M 토큰당, 예: \"3 15 0.3 USD\")");
    return 2;
  }
  const connection = addModelConnection(file, {
    id: parsed.positionals[0] as string,
    api,
    baseUrl,
    model,
    external: !parsed.flags.has("internal"),
    ...(profile === undefined ? {} : { profile }),
    ...(label === undefined ? {} : { label }),
    ...(keyEnv === undefined ? {} : { apiKeyEnv: keyEnv }),
    ...(parsed.flags.has("no-key") ? { noKey: true } : {}),
    ...(cost === undefined ? {} : { cost }),
  });
  io.out(`모델 연결을 더했습니다: ${connection.id} — ${connection.model} @ ${connection.baseUrl} (${connection.api}, 프로필 ${connection.profile}${connection.external ? ", 외부" : ""})`);
  if (connection.secret !== undefined) io.out(`  키 넣기: codeagent login --model ${connection.id}`);
  if (connection.external) {
    const settings = loadSettings(file).settings;
    if (!settings.commercial.enabled) io.out("  상용 모델이 꺼져 있습니다: codeagent model enable");
    io.out("  프로젝트마다 허용: codeagent model allow <폴더>");
  }
  return 0;
}

/** 처음 외부로 보낼 때 터미널에서 묻는다(대화형일 때만 넘긴다 — 없으면 코어가 보내지 않는다) */
export function createCliExternalConsent(io: CliIo, asker: LineAsker): ExternalConsentHandler {
  return async (request, signal) => {
    io.out("⚠ 이 프로젝트의 코드를 외부 모델로 처음 보냅니다.");
    io.out(`  모델: ${request.modelId} (${request.model})`);
    io.out(`  공급자: ${request.provider}`);
    io.out(`  비밀값 필터: ${request.redaction ? "켜짐" : "없음"}`);
    io.out("  허용하면 이 프로젝트·공급자는 다시 묻지 않습니다(codeagent model deny 로 거둘 수 있습니다).");
    try {
      const answer = await asker.question("보낼까요? [y/N] ", { signal: signal ?? new AbortController().signal });
      return /^(y|yes|예|ㅛ)$/i.test(answer.trim());
    } catch (error) {
      if (signal?.aborted === true) return false;
      throw error;
    }
  };
}
