/**
 * codeagent model check --full — qwen/H100 전환 점검 항목(5단계 M37, 점검표 10절).
 * 개발 PC 에는 H100 이 없으므로 판정 코드는 가짜 vLLM 으로 시험하고, 실제 판정은 반입 뒤 운영 서버에서 한다.
 *
 * - 추론 강도별 응답: 프로필의 강도마다 한 번. 오류(HTTP 400 — 파라미터 이름이 틀림)는 실패,
 *   강도를 바꿔도 추론 길이가 같거나 off 인데 추론이 나오면 경고(파라미터가 무시되는 듯 — 점검표 10-2).
 * - 긴 스트리밍: 출력이 길어도 끊기지 않는지(stream_interrupted 는 어댑터가 오류로 낸다).
 * - 프리픽스 캐시: 같은 앞부분을 두 번 → 둘째의 캐시 토큰, 강도를 바꿔 한 번 더 → 캐시가 깨지는지(PRD 6장).
 *   서버가 캐시 토큰을 알리지 않으면(vLLM --enable-prompt-tokens-details 없음) 판정 불가로 적는다(실패 아님).
 */
import { randomBytes } from "node:crypto";
import { ModelError, REASONING_LEVELS, type ChatOptions, type ModelProfile, type OpenAICompatibleProvider, type ReasoningLevel } from "@codeagent/core";
import type { CliIo } from "./io.js";

export interface FullCheckResult {
  failed: number;
  warnings: string[];
}

function failure(error: unknown): string {
  if (error instanceof ModelError) return `${error.code} — ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

/** 프롬프트 캐시를 볼 만큼 긴 앞부분(같은 실행 안에서는 같고, 실행마다 다르다 — 지난 실행의 캐시를 재지 않는다) */
export function cachePrefix(salt: string, lines = 400): string {
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet"];
  const out = [`참고 자료(${salt}) — 아래 줄은 캐시 확인용이다. 내용에 답하지 말라.`];
  for (let i = 0; i < lines; i++) out.push(`${String(i).padStart(4, "0")} ${words.map((w, j) => words[(i + j) % words.length] ?? w).join(" ")}`);
  return out.join("\n");
}

export async function fullChecks(provider: OpenAICompatibleProvider, profile: ModelProfile, options: ChatOptions, io: CliIo, start: number): Promise<FullCheckResult> {
  let failed = 0;
  const warnings: string[] = [];
  const levels = REASONING_LEVELS.filter((l) => profile.reasoning.levels[l] !== undefined);

  // 추론 강도별 응답
  io.out("");
  io.out(`[${start}] 추론 강도별 응답 (${levels.join("·")})`);
  const reasoningChars = new Map<ReasoningLevel, number>();
  for (const level of levels) {
    try {
      const started = Date.now();
      const r = await provider.chat({ messages: [{ role: "user", content: "17 × 23 은 얼마인가? 숫자만 답하라." }], reasoning: level }, options);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      if (!r.content.replace(/[,\s]/g, "").includes("391")) throw new Error(`답에 391 이 없습니다: ${r.content.trim().slice(0, 60)}`);
      reasoningChars.set(level, r.reasoning.length);
      io.out(`  ${level}: 통과 (${seconds}초, 추론 ${r.reasoning.length}자${r.usage === undefined ? "" : `, 출력 ${r.usage.completionTokens} 토큰`})`);
    } catch (error) {
      failed++;
      io.out(`  ${level}: 실패 — ${failure(error)}`);
      if (error instanceof ModelError && error.status === 400) io.out(`    프로필의 '${level}' 파라미터(${JSON.stringify(profile.reasoning.levels[level])})를 서버가 받지 않습니다 — 점검표 10-2`);
    }
  }
  const off = reasoningChars.get("off");
  if (off !== undefined && off > 0) warnings.push(`추론 강도 off 인데 추론 ${off}자가 나왔습니다 — 끄는 파라미터가 무시되는 듯합니다(vLLM qwen: chat_template_kwargs.enable_thinking 확인)`);
  const on = levels.filter((l) => l !== "off").map((l) => reasoningChars.get(l)).filter((n): n is number => n !== undefined);
  if (on.length >= 1 && on.every((n) => n === 0)) {
    warnings.push(`강도(${levels.filter((l) => l !== "off").join("·")})를 켜도 추론이 나오지 않습니다 — 서버가 추론을 따로 보내지 않거나(vLLM --reasoning-parser) 강도 파라미터가 무시되는 듯합니다`);
  } else if (on.length >= 2 && new Set(on).size === 1) warnings.push(`강도(${levels.filter((l) => l !== "off").join("·")})를 바꿔도 추론 길이가 같습니다(${on[0]}자) — 강도 파라미터가 무시되는 듯합니다`);

  // 긴 스트리밍
  io.out("");
  io.out(`[${start + 1}] 긴 스트리밍`);
  try {
    let deltas = 0;
    const started = Date.now();
    const r = await provider.chat(
      { messages: [{ role: "user", content: "1부터 300까지의 수를 공백으로 띄워 한 줄로 써라. 다른 말은 쓰지 말라." }], ...(levels.includes("off") ? { reasoning: "off" as const } : {}) },
      {
        ...options,
        onEvent: (e) => {
          if (e.type === "content") deltas++;
          options.onEvent?.(e);
        },
      },
    );
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    if (!/\b300\b/.test(r.content)) throw new Error(`끝(300)까지 오지 않았습니다: …${r.content.trim().slice(-60)}`);
    io.out(`  통과 (${seconds}초, 조각 ${deltas}개, 출력 ${r.content.length}자)`);
  } catch (error) {
    failed++;
    io.out(`  실패: ${failure(error)}`);
  }

  // 프리픽스 캐시
  io.out("");
  io.out(`[${start + 2}] 프리픽스 캐시`);
  const prefix = cachePrefix(randomBytes(4).toString("hex"));
  const base = levels.includes(profile.reasoning.default) ? profile.reasoning.default : levels[0];
  const other = levels.find((l) => l !== base);
  const ask = async (level: ReasoningLevel | undefined): Promise<{ prompt: number; cached: number | undefined }> => {
    const r = await provider.chat(
      { messages: [{ role: "system", content: prefix }, { role: "user", content: "'확인' 한 단어로만 답하라." }], ...(level === undefined ? {} : { reasoning: level }) },
      options,
    );
    return { prompt: r.usage?.promptTokens ?? 0, cached: r.usage?.cachedPromptTokens };
  };
  try {
    const first = await ask(base);
    const second = await ask(base);
    if (first.cached === undefined && second.cached === undefined) {
      io.out(`  판정 불가: 서버가 캐시 토큰을 알리지 않습니다(입력 ${second.prompt} 토큰) — vLLM 은 --enable-prompt-tokens-details 를 켜야 보입니다`);
      warnings.push("프리픽스 캐시 판정 불가(캐시 토큰 미보고)");
    } else {
      const hit = (second.cached ?? 0) > 0;
      io.out(`  같은 앞부분 두 번: 입력 ${second.prompt} 토큰 중 캐시 ${second.cached ?? 0}${hit ? " — 캐시 적중" : " — 캐시 없음"}`);
      if (!hit) warnings.push("같은 앞부분을 두 번 보내도 캐시 적중이 없습니다 — vLLM --enable-prefix-caching 확인");
      if (other !== undefined && hit) {
        const changed = await ask(other);
        const kept = (changed.cached ?? 0) > 0;
        io.out(`  강도 ${base} → ${other}: 캐시 ${changed.cached ?? 0}${kept ? " — 강도를 바꿔도 캐시 유지" : " — 강도를 바꾸면 캐시가 깨진다(작업 중 강도 바꾸기는 첫 호출이 느려진다)"}`);
      }
    }
  } catch (error) {
    failed++;
    io.out(`  실패: ${failure(error)}`);
  }
  for (const w of warnings) io.out(`  경고: ${w}`);
  return { failed, warnings };
}
