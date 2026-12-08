import type { ChatMessage } from "../model/types.js";

/**
 * 컨텍스트 예산(PRD 6장·7.7). 정확한 토큰 수 대신 글자 수로 어림한다(한글이 섞인 코드는 대략 글자 3개 ≈ 토큰 1~2개).
 * 넘으면 1) 오래된 도구 출력부터 앞부분만 남기고 2) 그래도 넘으면 오래된 단계를 한 줄 요약으로 바꾼다.
 * 고정 앞부분(시스템 프롬프트·프로젝트 정보·사용자 지시·계획)은 건드리지 않는다.
 */
export function estimateTokens(messages: readonly ChatMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += m.content.length + 8;
    if (m.role === "assistant" && m.toolCalls !== undefined) {
      for (const c of m.toolCalls) chars += c.name.length + c.arguments.length + 8;
    }
  }
  return Math.ceil(chars / 2.5);
}

export interface CompactResult {
  messages: ChatMessage[];
  beforeTokens: number;
  afterTokens: number;
  removedMessages: number;
}

const KEEP_RECENT_TOOL_RESULTS = 4;
const TRIMMED_CHARS = 400;

/** 한 단계: assistant(도구 호출) 하나와 그 도구 결과들, 또는 사용자 메시지 하나 */
function groupSteps(tail: ChatMessage[]): ChatMessage[][] {
  const groups: ChatMessage[][] = [];
  for (const m of tail) {
    const last = groups[groups.length - 1];
    if (m.role === "tool" && last !== undefined) last.push(m);
    else groups.push([m]);
  }
  return groups;
}

function summarize(group: ChatMessage[]): string {
  const head = group[0];
  if (head === undefined) return "";
  if (head.role === "assistant") {
    const calls = head.toolCalls?.map((c) => c.name).join(", ") ?? "";
    const results = group
      .filter((m): m is Extract<ChatMessage, { role: "tool" }> => m.role === "tool")
      .map((m) => `${m.name}: ${(m.content.split("\n")[0] ?? "").slice(0, 120)}`);
    return [calls === "" ? `답: ${head.content.slice(0, 120)}` : `도구 ${calls}`, ...results].join(" / ");
  }
  return `${head.role}: ${head.content.slice(0, 200)}`;
}

/**
 * keep: 앞부분 밖이지만 지우지 않을 메시지(대화 중에 실은 서브 프로젝트 AGENTS.md, M12).
 * 요약으로 바꾸는 단계에 들어 있어도 그 메시지는 원문 그대로 요약 앞에 남긴다.
 */
export function compactMessages(
  messages: readonly ChatMessage[],
  pinned: number,
  budget: number,
  keep: (m: ChatMessage) => boolean = () => false,
): CompactResult {
  const beforeTokens = estimateTokens(messages);
  if (beforeTokens <= budget) return { messages: [...messages], beforeTokens, afterTokens: beforeTokens, removedMessages: 0 };

  const head = messages.slice(0, pinned);
  let tail = messages.slice(pinned);

  // 1) 오래된 도구 출력 자르기(최근 몇 개는 남긴다)
  const toolIndexes = tail.flatMap((m, i) => (m.role === "tool" ? [i] : []));
  const trimmable = new Set(toolIndexes.slice(0, Math.max(0, toolIndexes.length - KEEP_RECENT_TOOL_RESULTS)));
  tail = tail.map((m, i) =>
    m.role === "tool" && trimmable.has(i) && m.content.length > TRIMMED_CHARS
      ? { ...m, content: `${m.content.slice(0, TRIMMED_CHARS)}\n… (오래된 출력이라 생략)` }
      : m,
  );
  let result = [...head, ...tail];
  if (estimateTokens(result) <= budget) {
    return { messages: result, beforeTokens, afterTokens: estimateTokens(result), removedMessages: 0 };
  }

  // 2) 오래된 단계부터 요약으로 바꾸기(마지막 두 단계는 남긴다 — 도구 호출과 결과의 짝을 깨지 않는다)
  const groups = groupSteps(tail);
  const summaries: string[] = [];
  const kept: ChatMessage[] = [];
  let removed = 0;
  while (groups.length > 2) {
    const group = groups.shift();
    if (group === undefined) break;
    kept.push(...group.filter(keep));
    const rest = group.filter((m) => !keep(m));
    if (rest.length > 0) {
      summaries.push(summarize(rest));
      removed += rest.length;
    }
    const note: ChatMessage[] =
      summaries.length === 0
        ? []
        : [{ role: "user", content: `(이전 단계 요약 — 컨텍스트 예산 때문에 줄였다)\n- ${summaries.join("\n- ")}` }];
    result = [...head, ...kept, ...note, ...groups.flat()];
    if (estimateTokens(result) <= budget) break;
  }
  return { messages: result, beforeTokens, afterTokens: estimateTokens(result), removedMessages: removed };
}
