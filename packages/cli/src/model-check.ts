/**
 * codeagent model check — 모델 연결과 도구 호출을 실제 서버로 확인한다.
 * 1단계 M1 완료 기준이자 M9 반입 후 점검 1·2번(모델 서버 접속, 도구 호출 파싱)에 쓴다.
 */
import { z } from "zod";
import {
  ModelError,
  REASONING_LEVELS,
  SettingsError,
  agentDirs,
  callWithTools,
  createProvider,
  loadSettings,
  probeGateway,
  describeQueue,
  assertCommercialEnabled,
  resolveModel,
  settingsFile,
  type ChatMessage,
  type ModelEvent,
  type ModelProfile,
  type OpenAICompatibleProvider,
  type ReasoningLevel,
  type ToolSpec,
} from "@codeagent/core";
import { parseArgs } from "./args.js";
import { fullChecks } from "./model-check-full.js";
import type { CliIo } from "./io.js";

const MODES = ["native", "json_text"] as const;
type Mode = (typeof MODES)[number];

const addTool: ToolSpec<{ a: number; b: number }> = {
  name: "add",
  description: "두 수 a, b 를 더한 값을 돌려준다.",
  input: z.strictObject({ a: z.number(), b: z.number() }),
};

export const MODEL_CHECK_USAGE = [
  "사용법: codeagent model check [--model <id>] [--mode native|json_text|both] [--reasoning off|low|medium|high] [--full]",
  "  --full  qwen/H100 전환 점검(점검표 10절): 추론 강도별 응답·긴 스트리밍·프리픽스 캐시(강도를 바꿔도 유지되는지)",
].join(String.fromCharCode(10));

function describeEvent(event: ModelEvent): string | undefined {
  if (event.type === "retry") return `  재시도 ${event.attempt}회 (${event.delayMs}ms 뒤): ${event.reason}`;
  if (event.type === "queue") return event.position > 0 ? `  대기 중 — 순번 ${event.position} (앞에 ${event.ahead}건)` : "  차례가 와서 처리 시작";
  if (event.type === "format_retry") return `  형식 오류로 다시 묻기 ${event.attempt}회: ${event.reason}`;
  return undefined;
}

function failure(error: unknown): string {
  if (error instanceof ModelError) return `${error.code} — ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export async function modelCheck(args: readonly string[], io: CliIo): Promise<number> {
  const parsed = parseArgs(args, ["model", "mode", "reasoning"], ["full"]);
  if (!parsed.ok || parsed.positionals.length > 0) {
    io.err(parsed.ok ? `모르는 인자: ${parsed.positionals.join(" ")}` : parsed.error);
    io.err(MODEL_CHECK_USAGE);
    return 2;
  }
  const modeArg = parsed.values.get("mode") ?? "both";
  if (modeArg !== "both" && !MODES.includes(modeArg as Mode)) {
    io.err(MODEL_CHECK_USAGE);
    return 2;
  }
  const modes: Mode[] = modeArg === "both" ? [...MODES] : [modeArg as Mode];
  const reasoningArg = parsed.values.get("reasoning");
  if (reasoningArg !== undefined && !REASONING_LEVELS.includes(reasoningArg as ReasoningLevel)) {
    io.err(MODEL_CHECK_USAGE);
    return 2;
  }
  const reasoning = reasoningArg as ReasoningLevel | undefined;

  let provider: OpenAICompatibleProvider;
  let profile: ModelProfile;
  try {
    const loaded = loadSettings(settingsFile(agentDirs()));
    const resolved = resolveModel(loaded.settings, parsed.values.get("model"));
    assertCommercialEnabled(loaded.settings, resolved.connection, "모델 확인");
    provider = createProvider(resolved, loaded.settings);
    profile = resolved.profile;
    io.out(`설정: ${loaded.file ?? "기본값(설정 파일 없음)"}`);
    io.out(`모델: ${resolved.connection.id} — ${resolved.connection.model} @ ${resolved.connection.baseUrl} (프로필 ${resolved.connection.profile})`);
  } catch (error) {
    io.err(error instanceof SettingsError ? error.message : failure(error));
    return 2;
  }

  // 게이트웨이면 인증·순번·사용량까지 본다(2단계 M15). 직접 접속(Ollama·vLLM)이면 건너뛴다.
  let gateway = false;
  try {
    const probe = await probeGateway(
      { baseUrl: provider.config.baseUrl, apiKey: provider.config.apiKey },
      io.signal === undefined ? {} : { signal: io.signal },
    );
    if (probe.kind === "unauthorized") {
      io.out(`게이트웨이 인증 실패(HTTP ${probe.httpStatus}): ${probe.message}`);
      io.out("codeagent login 으로 토큰을 넣거나 설정의 secret·apiKeyEnv 를 확인하세요.");
      return 1;
    }
    if (probe.kind === "gateway") {
      gateway = true;
      io.out("게이트웨이: 인증 통과");
      describeQueue(probe.status).forEach((line) => io.out(`  ${line}`));
    }
  } catch {
    // 연결 문제는 아래 [1] 이 재시도와 함께 보여 준다
  }

  let queueSeen = false;
  let lastQueue: string | undefined;
  const options = {
    ...(io.signal !== undefined ? { signal: io.signal } : {}),
    onEvent: (event: ModelEvent) => {
      if (event.type === "queue") {
        queueSeen = true;
        const key = `${event.position}/${event.ahead}`;
        if (key === lastQueue) return;
        lastQueue = key;
      }
      const line = describeEvent(event);
      if (line !== undefined) io.out(line);
    },
  };
  const withReasoning = reasoning !== undefined ? { reasoning } : {};
  let failed = 0;

  io.out("");
  io.out("[1] 스트리밍 응답");
  try {
    const started = Date.now();
    const response = await provider.chat(
      { messages: [{ role: "user", content: "'준비됨' 이라는 한 단어로만 답하라." }], ...withReasoning },
      options,
    );
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    const usage = response.usage !== undefined ? `, 토큰 ${response.usage.promptTokens}+${response.usage.completionTokens}` : "";
    if (response.content.trim() === "") throw new Error("답이 비어 있습니다");
    io.out(`  통과 (${seconds}초${usage}, 추론 ${response.reasoning.length}자): ${response.content.trim().slice(0, 80)}`);
    if (gateway) {
      if (response.usage === undefined) throw new Error("게이트웨이 응답에 사용량 조각이 없습니다");
      io.out(`  게이트웨이: 사용량 반영 확인, 순번 주석 ${queueSeen ? "받음" : "없음(기다리지 않았음)"}`);
    }
  } catch (error) {
    io.out(`  실패: ${failure(error)}`);
    return 1;
  }

  for (const [index, mode] of modes.entries()) {
    io.out("");
    io.out(`[${index + 2}] 도구 호출 (${mode})`);
    const modeProfile: ModelProfile = { ...profile, toolCallMode: mode };
    const messages: ChatMessage[] = [
      { role: "system", content: "너는 도구를 써서 계산하는 도우미다. 계산은 반드시 도구로 한다." },
      { role: "user", content: "add 도구로 2와 3을 더하고, 결과를 알려라." },
    ];
    try {
      const started = Date.now();
      const first = await callWithTools(provider, modeProfile, { messages, tools: [addTool as ToolSpec], ...withReasoning }, options);
      if (first.kind !== "tool_calls") throw new Error(`도구를 부르지 않고 답했습니다: ${first.text.slice(0, 80)}`);
      const call = first.calls[0];
      const input = call?.input as { a: number; b: number } | undefined;
      if (call?.name !== "add" || input === undefined || input.a + input.b !== 5) {
        throw new Error(`예상과 다른 호출: ${JSON.stringify(first.calls)}`);
      }
      io.out(`  호출 통과: add(${JSON.stringify(input)})`);
      const followUp: ChatMessage[] = [
        ...messages,
        first.message,
        { role: "tool", toolCallId: call.id, name: "add", content: String(input.a + input.b) },
      ];
      const second = await callWithTools(provider, modeProfile, { messages: followUp, tools: [addTool as ToolSpec], ...withReasoning }, options);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (second.kind !== "answer") throw new Error(`결과를 받은 뒤에도 도구를 다시 불렀습니다: ${JSON.stringify(second.calls)}`);
      if (!second.text.includes("5")) throw new Error(`답에 결과(5)가 없습니다: ${second.text.slice(0, 80)}`);
      io.out(`  결과 전달 통과 (${seconds}초): ${second.text.trim().slice(0, 80)}`);
    } catch (error) {
      failed++;
      io.out(`  실패: ${failure(error)}`);
    }
  }

  let warnings = 0;
  if (parsed.flags.has("full")) {
    const full = await fullChecks(provider, profile, options, io, modes.length + 2);
    failed += full.failed;
    warnings = full.warnings.length;
  }

  io.out("");
  io.out(failed === 0 ? `모두 통과${warnings > 0 ? ` (경고 ${warnings}건 — 위의 경고를 점검표에 적으세요)` : ""}` : `실패 ${failed}건`);
  return failed === 0 ? 0 : 1;
}
