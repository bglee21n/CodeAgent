/**
 * 게이트웨이 설정(gateway.json). 상대 경로는 설정 파일이 있는 폴더 기준이다.
 * 비밀값(상류 API 키)은 파일에 두지 않고 환경변수 이름만 적는다.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

/** 같은 장비에서만 닿는 주소(평문 http 를 허용한다) */
export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

export const GatewayConfigSchema = z.strictObject({
  listen: z
    .strictObject({
      /** 프록시 뒤면 127.0.0.1, 직접 TLS 면 0.0.0.0 */
      host: z.string().min(1).default("127.0.0.1"),
      port: z.int().min(0).max(65535).default(8400),
    })
    .default({ host: "127.0.0.1", port: 8400 }),
  upstream: z.strictObject({
    /** OpenAI 호환 API 주소(…/v1). vLLM·Ollama */
    baseUrl: z.url(),
    /** 상류가 키를 요구하면 그 키가 든 환경변수 이름 */
    apiKeyEnv: z.string().min(1).optional(),
    /** 상류 응답 머리까지 기다리는 시간 */
    connectTimeoutMs: z.int().positive().default(120_000),
  }),
  /** 상류로 동시에 보내는 요청 수(vLLM max_num_seqs 와 맞춘다) */
  concurrency: z.int().positive().default(4),
  /** 기다릴 수 있는 요청 수. 넘으면 503 + Retry-After */
  maxQueue: z.int().min(0).default(32),
  /** 큐가 찼을 때 Retry-After(초) */
  retryAfterSeconds: z.int().positive().default(10),
  /** 스트리밍 요청에 대기 순번 주석을 보내는 간격 */
  queueCommentIntervalMs: z.int().positive().default(3000),
  /** 사용자 토큰 파일(사용자 ID 와 토큰의 SHA-256 만) */
  tokensFile: z.string().min(1).default("tokens.json"),
  /** 접속·사용량 로그 폴더 */
  logDir: z.string().min(1).default("logs"),
  /** 로그 보존 일수 */
  logRetentionDays: z.int().positive().default(90),
  /** 직접 https. 없으면 http(프록시 뒤) */
  tls: z.strictObject({ certFile: z.string().min(1), keyFile: z.string().min(1) }).optional(),
  /** 이 주소에서 온 요청만 X-Forwarded-For 를 믿는다 */
  trustedProxies: z.array(z.string().min(1)).default([]),
  limits: z
    .strictObject({
      /** 요청 본문 상한 */
      maxBodyBytes: z.int().positive().default(16 * 1024 * 1024),
      /** max_tokens·max_completion_tokens 상한(넘으면 이 값으로 줄인다) */
      maxTokens: z.int().positive().optional(),
      /** 쓸 수 있는 모델 이름. 비면 상류의 모든 모델 */
      models: z.array(z.string().min(1)).default([]),
    })
    .default({ maxBodyBytes: 16 * 1024 * 1024, models: [] }),
})
  // 사내망에는 TLS 로만 연다(PRD 6장·15.5). 평문 http 는 같은 장비(프록시가 TLS 를 끝냄)이거나,
  // 다른 장비의 프록시를 trustedProxies 로 밝힌 경우만 — 토큰이 평문으로 사내망을 지나지 않게
  .superRefine((c, ctx) => {
    if (c.tls === undefined && !isLoopbackHost(c.listen.host) && c.trustedProxies.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["tls"],
        message: `TLS 없이 ${c.listen.host} 로 열 수 없습니다(토큰이 평문으로 오갑니다). tls 에 인증서를 주거나, TLS 를 끝내는 프록시 뒤라면 listen.host 를 127.0.0.1 로 두거나 trustedProxies 에 프록시 주소를 적습니다`,
      });
    }
  });
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;

export interface LoadedConfig {
  config: GatewayConfig;
  file: string;
  /** 절대 경로로 푼 파일들 */
  tokensFile: string;
  logDir: string;
  tls?: { certFile: string; keyFile: string };
}

export class ConfigError extends Error {}

export function resolveConfig(config: GatewayConfig, file: string): LoadedConfig {
  const dir = path.dirname(path.resolve(file));
  const abs = (p: string): string => path.resolve(dir, p);
  return {
    config,
    file: path.resolve(file),
    tokensFile: abs(config.tokensFile),
    logDir: abs(config.logDir),
    ...(config.tls === undefined ? {} : { tls: { certFile: abs(config.tls.certFile), keyFile: abs(config.tls.keyFile) } }),
  };
}

export function parseConfig(value: unknown, file: string): LoadedConfig {
  const parsed = GatewayConfigSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join(".") || "(전체)"}: ${i.message}`).join("\n");
    throw new ConfigError(`게이트웨이 설정이 올바르지 않습니다(${file}):\n${issues}`);
  }
  return resolveConfig(parsed.data, file);
}

export function loadConfig(file: string): LoadedConfig {
  let text: string;
  try {
    text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch (error) {
    throw new ConfigError(`게이트웨이 설정 파일을 읽지 못했습니다: ${file} (${(error as Error).message})`);
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new ConfigError(`게이트웨이 설정이 JSON 이 아닙니다: ${file} (${(error as Error).message})`);
  }
  return parseConfig(value, file);
}

/** gateway.json 예시(codeagent-gateway config example) */
export const EXAMPLE_CONFIG = {
  listen: { host: "127.0.0.1", port: 8400 },
  upstream: { baseUrl: "http://127.0.0.1:8000/v1" },
  concurrency: 4,
  maxQueue: 32,
  tokensFile: "tokens.json",
  logDir: "logs",
  logRetentionDays: 90,
  trustedProxies: [],
  limits: { maxBodyBytes: 16777216, models: [] },
};
