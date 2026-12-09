/**
 * codeagent bench context — 컨텍스트 길이별 prefill·첫 토큰·전체 시간과 동시 사용(5단계 M37, 점검표 10-3·10-4).
 * 운영 H100(qwen, vLLM)에서 128K·512K·1M 과 5명 동시(128K × 5)를 재는 도구다. 개발 PC 에서는 Ollama 로 작은 크기만
 * 돌려 도구가 도는지 본다. 요청마다 앞부분을 다르게 해 프리픽스 캐시를 타지 않게 한다(콜드 prefill 을 잰다).
 * 결과는 표로 보여 주고 --out 이면 JSON(+ 같은 이름 .md)으로 남긴다 — eval/baselines/ 에 넣는다.
 * 운영 서버를 재면 그동안 실사용자의 요청이 밀린다 — 사용자가 적은 시간에 돌린다(점검표 10절).
 */
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  ModelError,
  SettingsError,
  agentDirs,
  assertCommercialEnabled,
  createProvider,
  loadSettings,
  resolveModel,
  settingsFile,
  type OpenAICompatibleProvider,
  type ReasoningLevel,
} from "@codeagent/core";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";

export const BENCH_USAGE = [
  "사용법: codeagent bench context [--model <id>] [--sizes 2k,8k] [--concurrency 1,5] [--out <파일.json>] [--label <이름>]",
  "  --sizes        입력 토큰 크기(k = 1024). 운영 H100: 128k,512k,1m",
  "  --concurrency  동시 요청 수(크기마다). 운영: 1,5",
  "  첫 요청으로 이 서버의 글자당 토큰 비율을 맞춘 뒤 크기를 만든다. 크기는 서버가 알려 준 입력 토큰으로 기록한다.",
].join(String.fromCharCode(10));

export interface BenchSample {
  size: number;
  concurrency: number;
  promptTokens?: number;
  /** 요청 → 첫 조각(내용·추론 어느 쪽이든). prefill 시간에 가깝다 */
  firstTokenMs?: number;
  totalMs: number;
  /** 게이트웨이 대기 순번 최댓값(직접 접속이면 없음) */
  maxQueue?: number;
  error?: string;
}

export interface BenchRun {
  at: string;
  label: string;
  model: string;
  profile: string;
  /** 첫 요청으로 잰 글자당 토큰 */
  tokensPerChar: number;
  samples: BenchSample[];
}

export function parseSize(text: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([km]?)$/i.exec(text.trim());
  if (m === null) return undefined;
  const n = Number(m[1]) * (m[2]?.toLowerCase() === "k" ? 1024 : m[2]?.toLowerCase() === "m" ? 1024 * 1024 : 1);
  return Number.isFinite(n) && n >= 1 ? Math.round(n) : undefined;
}

/** 대략 chars 글자의 채움 글(앞에 salt — 요청마다 달라 캐시를 타지 않는다) */
export function filler(salt: string, chars: number): string {
  const words = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima"];
  const parts: string[] = [`[${salt}]`];
  let length = parts[0]?.length ?? 0;
  for (let i = 0; length < chars; i++) {
    const line = `${i} ${words[i % words.length] ?? ""} ${words[(i * 7) % words.length] ?? ""} ${words[(i * 5) % words.length] ?? ""}.`;
    parts.push(line);
    length += line.length + 1;
  }
  return parts.join("\n");
}

async function once(provider: OpenAICompatibleProvider, chars: number, reasoning: ReasoningLevel | undefined, signal: AbortSignal | undefined): Promise<Omit<BenchSample, "size" | "concurrency">> {
  const started = Date.now();
  let first: number | undefined;
  let maxQueue: number | undefined;
  try {
    const r = await provider.chat(
      {
        messages: [
          { role: "system", content: filler(randomBytes(6).toString("hex"), chars) },
          { role: "user", content: "'끝' 한 단어로만 답하라." },
        ],
        ...(reasoning === undefined ? {} : { reasoning }),
      },
      {
        ...(signal === undefined ? {} : { signal }),
        onEvent: (e) => {
          if ((e.type === "content" || e.type === "reasoning") && first === undefined) first = Date.now() - started;
          if (e.type === "queue") maxQueue = Math.max(maxQueue ?? 0, e.position);
        },
      },
    );
    return {
      totalMs: Date.now() - started,
      ...(r.usage === undefined ? {} : { promptTokens: r.usage.promptTokens }),
      ...(first === undefined ? {} : { firstTokenMs: first }),
      ...(maxQueue === undefined ? {} : { maxQueue }),
    };
  } catch (error) {
    return { totalMs: Date.now() - started, error: error instanceof ModelError ? `${error.code}: ${error.message}` : String(error) };
  }
}

function seconds(ms: number | undefined): string {
  return ms === undefined ? "-" : (ms / 1000).toFixed(1);
}

export function benchTable(run: BenchRun): string[] {
  const lines = [
    `# 컨텍스트 측정 — ${run.label} (${run.model}, 프로필 ${run.profile})`,
    "",
    `- 실행: ${run.at}, 글자당 토큰 ${run.tokensPerChar.toFixed(3)}`,
    "",
    "| 목표 크기 | 동시 | 입력 토큰(서버) | 첫 토큰 초 | 전체 초 | 대기 순번 최대 | 오류 |",
    "| ---: | ---: | ---: | ---: | ---: | ---: | --- |",
  ];
  for (const s of run.samples) {
    lines.push(`| ${s.size} | ${s.concurrency} | ${s.promptTokens ?? "-"} | ${seconds(s.firstTokenMs)} | ${seconds(s.totalMs)} | ${s.maxQueue ?? "-"} | ${s.error ?? ""} |`);
  }
  return lines;
}

export async function benchCommand(args: readonly string[], io: CliIo): Promise<number> {
  const [sub, ...rest] = args;
  if (sub !== "context") {
    io.err(BENCH_USAGE);
    return 2;
  }
  const parsed = parseArgs(rest, ["model", "sizes", "concurrency", "out", "label"]);
  if (!parsed.ok || parsed.positionals.length > 0) {
    io.err(parsed.ok ? `모르는 인자: ${parsed.positionals.join(" ")}` : parsed.error);
    io.err(BENCH_USAGE);
    return 2;
  }
  const sizes = (parsed.values.get("sizes") ?? "2k,8k").split(",").map(parseSize);
  const levels = (parsed.values.get("concurrency") ?? "1").split(",").map((c) => Number(c));
  if (sizes.some((s) => s === undefined) || levels.some((c) => !Number.isInteger(c) || c < 1 || c > 32)) {
    io.err("--sizes 는 2k,8k 처럼, --concurrency 는 1~32 정수 목록입니다");
    return 2;
  }

  let provider: OpenAICompatibleProvider;
  let modelId: string;
  let profileName: string;
  let reasoning: ReasoningLevel | undefined;
  try {
    const loaded = loadSettings(settingsFile(agentDirs()));
    const resolved = resolveModel(loaded.settings, parsed.values.get("model"));
    assertCommercialEnabled(loaded.settings, resolved.connection, "컨텍스트 측정");
    provider = createProvider(resolved, loaded.settings);
    modelId = resolved.connection.id;
    profileName = resolved.connection.profile;
    // 추론 출력이 시간을 흐리지 않게 가장 낮은 강도로
    reasoning = (["off", "low"] as const).find((l) => resolved.profile.reasoning.levels[l] !== undefined);
  } catch (error) {
    io.err(error instanceof SettingsError ? error.message : String(error));
    return 2;
  }

  // 글자당 토큰 맞추기(토크나이저를 모른다 — 서버가 센 입력 토큰으로)
  const probeChars = 4000;
  const probe = await once(provider, probeChars, reasoning, io.signal);
  if (probe.error !== undefined || probe.promptTokens === undefined) {
    io.err(`첫 요청 실패 — ${probe.error ?? "서버가 입력 토큰 수를 알려 주지 않습니다(include_usage)"}`);
    return 1;
  }
  const tokensPerChar = probe.promptTokens / probeChars;
  io.out(`모델 ${modelId}: 글자당 토큰 ${tokensPerChar.toFixed(3)} (${probeChars}자 → ${probe.promptTokens} 토큰)`);

  const run: BenchRun = { at: new Date().toISOString(), label: parsed.values.get("label") ?? modelId, model: modelId, profile: profileName, tokensPerChar, samples: [] };
  for (const size of sizes as number[]) {
    for (const concurrency of levels) {
      io.out(`… ${size} 토큰 × ${concurrency}`);
      const chars = Math.max(100, Math.round(size / tokensPerChar));
      const results = await Promise.all(Array.from({ length: concurrency }, () => once(provider, chars, reasoning, io.signal)));
      for (const r of results) {
        const sample: BenchSample = { size, concurrency, ...r };
        run.samples.push(sample);
        io.out(`  입력 ${r.promptTokens ?? "-"} · 첫 토큰 ${seconds(r.firstTokenMs)}초 · 전체 ${seconds(r.totalMs)}초${r.maxQueue === undefined ? "" : ` · 대기 순번 최대 ${r.maxQueue}`}${r.error === undefined ? "" : ` · 오류 ${r.error}`}`);
      }
      if (io.signal?.aborted === true) break;
    }
  }
  io.out("");
  benchTable(run).forEach((l) => io.out(l));
  const out = parsed.values.get("out");
  if (out !== undefined) {
    const file = path.resolve(out);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, `${JSON.stringify(run, null, 2)}\n`, "utf8");
    writeFileSync(file.replace(/\.json$/i, "") + ".md", `${benchTable(run).join("\n")}\n`, "utf8");
    io.out(`저장: ${file}`);
  }
  return run.samples.some((s) => s.error !== undefined) ? 1 : 0;
}
