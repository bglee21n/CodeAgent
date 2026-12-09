/**
 * 규칙 후보 만들기(4단계 M30): 지시문 → 거르기 → (걸린 문장이 있을 때만) 모델 → 검사·1회 재시도 → 후보.
 * 입력은 지시문 글과 대상 AGENTS.md 내용뿐이다 — 도구 출력·작업 대화는 받지 않는다.
 */
import { randomUUID } from "node:crypto";
import type { ReasoningLevel } from "../config/schema.js";
import type { ChatMessage, ModelProvider } from "../model/types.js";
import { RuleOutputSchema, checkRuleOutput, ruleExtractionMessages, ruleSentences, toCandidates, type RuleCandidate, type RuleOutput, type RuleTarget } from "./candidates.js";

export interface ProposeRulesInput {
  /** 사용자가 직접 입력한 지시문 */
  instruction: string;
  triggers: readonly string[];
  targets: readonly RuleTarget[];
  /** 파일 상한(자) — 넘으면 overLimit */
  fileLimit: number;
  provider: ModelProvider;
  /** 세션은 프로필이 지원하면 "low"(측정으로 정했다) */
  reasoning?: ReasoningLevel;
  signal?: AbortSignal;
  newId?: () => string;
}

export interface ProposeRulesResult {
  candidates: RuleCandidate[];
  /** 거르기에 걸린 문장(없으면 모델을 부르지 않았다) */
  sentences: string[];
  modelCalls: number;
  /** 모델 출력이 끝내 형식에 맞지 않았다 */
  error?: string;
}

function parseOutput(text: string): { ok: true; value: RuleOutput } | { ok: false; error: string } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return { ok: false, error: "JSON 객체가 없습니다" };
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return { ok: false, error: "JSON 으로 해석할 수 없습니다" };
  }
  const parsed = RuleOutputSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: `형식이 다릅니다: ${parsed.error.issues.map((i) => `${i.path.join(".")} ${i.message}`).join("; ")}` };
  return { ok: true, value: parsed.data };
}

export async function proposeRules(input: ProposeRulesInput): Promise<ProposeRulesResult> {
  const sentences = ruleSentences(input.instruction, input.triggers);
  if (sentences.length === 0) return { candidates: [], sentences, modelCalls: 0 };
  const messages: ChatMessage[] = ruleExtractionMessages(sentences, input.targets);
  let modelCalls = 0;
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    modelCalls++;
    const response = await input.provider.chat({ messages, jsonOutput: true, ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }) }, input.signal === undefined ? {} : { signal: input.signal });
    const parsed = parseOutput(response.content);
    const errors = parsed.ok ? checkRuleOutput(parsed.value, sentences, input.targets) : [parsed.error];
    if (parsed.ok && errors.length === 0) {
      return {
        candidates: toCandidates(parsed.value, { sentences, targets: input.targets, fileLimit: input.fileLimit, newId: input.newId ?? randomUUID }),
        sentences,
        modelCalls,
      };
    }
    lastError = errors.join("\n");
    messages.push({ role: "assistant", content: response.content }, { role: "user", content: `출력이 규칙에 맞지 않는다. 고쳐서 JSON 객체 하나만 다시 낸다:\n${lastError}` });
  }
  return { candidates: [], sentences, modelCalls, error: lastError };
}
