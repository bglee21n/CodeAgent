/**
 * 모델 연결 → 공급자 객체(5단계 M34). 인증 키(보관소·환경변수)를 읽고 연결의 API 형식(api)으로 어댑터를 고른다.
 * openai.ts·anthropic.ts 의 순환 import 를 피하려고 여기에 둔다.
 */
import { SettingsError, type ResolvedModel } from "../config/load.js";
import type { Settings } from "../config/schema.js";
import { agentDirs } from "../paths.js";
import { SecretStore, secretsDir } from "../secrets/store.js";
import { AnthropicProvider } from "./anthropic.js";
import { OpenAICompatibleProvider, type ProviderDeps } from "./openai.js";

export function createProvider(
  resolved: ResolvedModel,
  settings: Settings,
  env: Readonly<Record<string, string | undefined>> = process.env,
  deps: ProviderDeps = {},
): OpenAICompatibleProvider {
  const { connection, profile } = resolved;
  let apiKey: string | undefined;
  if (connection.apiKeyEnv !== undefined && connection.secret !== undefined) {
    throw new SettingsError("모델 연결", [`${connection.id}: apiKeyEnv 와 secret 중 하나만 씁니다`]);
  }
  if (connection.secret !== undefined) {
    const read = deps.readSecret ?? new SecretStore(secretsDir(agentDirs())).reader();
    try {
      apiKey = read(connection.secret);
    } catch (error) {
      throw new SettingsError("모델 연결", [`${connection.id}: ${error instanceof Error ? error.message : String(error)}`]);
    }
    if (apiKey === undefined || apiKey === "") {
      throw new SettingsError("모델 연결", [
        `${connection.id}: 저장된 토큰 ${connection.secret} 이(가) 없습니다. codeagent login --model ${connection.id} 로 넣으세요`,
      ]);
    }
  }
  if (connection.apiKeyEnv !== undefined) {
    apiKey = env[connection.apiKeyEnv];
    if (apiKey === undefined || apiKey === "") {
      throw new SettingsError("모델 연결", [`${connection.id}: 환경변수 ${connection.apiKeyEnv} 에 인증 키가 없습니다`]);
    }
  }
  const config = { baseUrl: connection.baseUrl, model: connection.model, apiKey, profile, timeouts: settings.timeouts, retry: settings.retry, external: connection.external };
  // API 형식(5단계 M34) — 연결·시간 제한·재시도·외부 전송 관문은 같은 코드, 본문·스트림 해석만 다르다
  return connection.api === "anthropic" ? new AnthropicProvider(config, deps) : new OpenAICompatibleProvider(config, deps);
}
