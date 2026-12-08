import type { ChatRequest, ChatResponse, ModelProvider } from "../../src/model/types.js";

type Step = (request: ChatRequest, signal?: AbortSignal) => ChatResponse | Promise<ChatResponse>;

/** 정해 둔 응답을 차례로 돌려주는 가짜 모델 */
export class ScriptedProvider implements ModelProvider {
  readonly requests: ChatRequest[] = [];
  constructor(private readonly script: Step[]) {}
  chat(request: ChatRequest, options?: { signal?: AbortSignal }): Promise<ChatResponse> {
    this.requests.push({ ...request, messages: [...request.messages] });
    const next = this.script.shift();
    if (next === undefined) throw new Error("가짜 모델의 대본이 끝났습니다");
    return Promise.resolve(next(request, options?.signal));
  }
}

export const answer =
  (content: string): Step =>
  (): ChatResponse => ({ content, reasoning: "", toolCalls: [], finishReason: "stop", usage: { promptTokens: 10, completionTokens: 5 } });

let callSeq = 0;
export const call =
  (name: string, args: unknown): Step =>
  (): ChatResponse => ({
    content: "",
    reasoning: "",
    toolCalls: [{ id: `c${++callSeq}`, name, arguments: JSON.stringify(args) }],
    finishReason: "tool_calls",
    usage: undefined,
  });
