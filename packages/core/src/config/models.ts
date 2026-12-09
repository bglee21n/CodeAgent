/**
 * 모델 연결 등록(5단계 M34). 상용 공급자는 바뀔 수 있으므로 코드가 아니라 사용자 설정의 models[] 에 연결을
 * 더하고 뺀다. CLI(codeagent model add|remove)와 확장(모델 추가 명령, config/modelAdd)이 같은 함수를 쓴다.
 * 사용자 범위에만 쓴다 — 워크스페이스는 모델을 더할 수 없다(allowedModels 로 빼기만, narrow.ts).
 * 키 값은 설정에 쓰지 않는다: 연결에는 보관소 이름(secret)만 두고, 값은 codeagent login·VS Code SecretStorage 로.
 */
import { loadSettings, SettingsError } from "./load.js";
import { writeUserSetting } from "./editor.js";
import { MODEL_APIS, type ModelApi, type ModelConnection, type ModelCost } from "./schema.js";

/** API 형식별 기본 프로필(defaults.ts) */
export const DEFAULT_PROFILE_FOR_API: Record<ModelApi, string> = { openai: "commercial", anthropic: "commercial-anthropic" };

export interface AddModelInput {
  id: string;
  api: ModelApi;
  baseUrl: string;
  model: string;
  /** 없으면 API 형식의 기본 프로필 */
  profile?: string;
  label?: string;
  /** 기본 true(상용 공급자). 사내 서버면 false */
  external?: boolean;
  /** 키를 환경변수에서 읽는다(없으면 보관소 이름 secret = id) */
  apiKeyEnv?: string;
  /** 키가 필요 없는 서버(사내 Ollama 등) */
  noKey?: boolean;
  /** 1M 토큰당 단가(5단계 M35) */
  cost?: ModelCost;
}

export function isModelApi(value: string): value is ModelApi {
  return (MODEL_APIS as readonly string[]).includes(value);
}

/** 사용자 설정에 모델 연결 하나를 더한다(같은 id 는 거부). 검증은 설정 스키마 그대로 — 지나야 쓴다 */
export function addModelConnection(userFile: string, input: AddModelInput): ModelConnection {
  const settings = loadSettings(userFile).settings;
  if (settings.models.some((m) => m.id === input.id)) {
    throw new SettingsError("모델 추가", [`이미 있는 모델 id: ${input.id} (codeagent model remove ${input.id} 뒤에 다시 더하세요)`]);
  }
  if (input.apiKeyEnv !== undefined && input.noKey === true) throw new SettingsError("모델 추가", ["키 환경변수와 키 없음을 함께 쓸 수 없습니다"]);
  const connection: ModelConnection = {
    id: input.id,
    ...(input.label === undefined ? {} : { label: input.label }),
    baseUrl: input.baseUrl,
    api: input.api,
    model: input.model,
    profile: input.profile ?? DEFAULT_PROFILE_FOR_API[input.api],
    external: input.external ?? true,
    ...(input.cost === undefined ? {} : { cost: input.cost }),
    ...(input.apiKeyEnv !== undefined ? { apiKeyEnv: input.apiKeyEnv } : input.noKey === true ? {} : { secret: input.id }),
  };
  writeUserSetting(userFile, "models", [...settings.models, connection]);
  return connection;
}

/** 사용자 설정에서 모델 연결을 뺀다. 기본 모델이면 남은 첫 모델로 바꾼다. 마지막 하나는 뺄 수 없다 */
export function removeModelConnection(userFile: string, id: string): { removed: ModelConnection; defaultModel: string } {
  const settings = loadSettings(userFile).settings;
  const removed = settings.models.find((m) => m.id === id);
  if (removed === undefined) throw new SettingsError("모델 삭제", [`없는 모델 id: ${id}`]);
  const rest = settings.models.filter((m) => m.id !== id);
  const first = rest[0];
  if (first === undefined) throw new SettingsError("모델 삭제", ["마지막 모델은 뺄 수 없습니다(모델이 하나는 있어야 합니다)"]);
  const defaultModel = settings.defaultModel === id ? first.id : settings.defaultModel;
  // 기본 모델·계획 모델을 먼저 옮긴다 — 빠진 모델을 가리킨 채 쓰면 검증에 걸린다
  if (defaultModel !== settings.defaultModel) writeUserSetting(userFile, "defaultModel", defaultModel);
  if (settings.routing.plan === id) writeUserSetting(userFile, "routing.plan", undefined);
  writeUserSetting(userFile, "models", rest);
  return { removed, defaultModel };
}

/** 등록된 연결의 단가를 바꾸거나(cost) 지운다(undefined) — 5단계 M35 */
export function setModelCost(userFile: string, id: string, cost: ModelCost | undefined): ModelConnection {
  const settings = loadSettings(userFile).settings;
  const index = settings.models.findIndex((m) => m.id === id);
  const found = settings.models[index];
  if (found === undefined) throw new SettingsError("모델 단가", [`없는 모델 id: ${id}`]);
  const next: ModelConnection = { ...found };
  if (cost === undefined) delete next.cost;
  else next.cost = cost;
  writeUserSetting(userFile, "models", settings.models.map((m, i) => (i === index ? next : m)));
  return next;
}

/** "3 15 USD" · "3 15 0.3 USD" → 단가. 형식이 틀리면 undefined */
export function parseModelCost(words: readonly string[]): ModelCost | undefined {
  const currency = words[words.length - 1];
  const nums = words.slice(0, -1).map(Number);
  if (currency === undefined || !/^[A-Z]{3}$/.test(currency) || (nums.length !== 2 && nums.length !== 3) || nums.some((n) => !Number.isFinite(n) || n < 0)) return undefined;
  const [inputPer1M, outputPer1M, cachedInputPer1M] = nums as [number, number, number | undefined];
  return { currency, inputPer1M, outputPer1M, ...(cachedInputPer1M === undefined ? {} : { cachedInputPer1M }) };
}
