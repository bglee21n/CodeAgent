/**
 * 모델 게이트웨이 알아보기(2단계 계획 M15). 게이트웨이는 OpenAI 호환 경로 말고 GET /v1/queue 를 더 갖는다.
 * 코어는 게이트웨이 패키지를 import 하지 않는다 — 둘이 공유하는 것은 HTTP 규약뿐이다.
 */
import { z } from "zod";
import { ModelError } from "./errors.js";

const PositionSchema = z.object({ position: z.int().min(0), ahead: z.int().min(0) });

export const GatewayQueueSchema = z.object({
  user: z.string(),
  waiting: z.int().min(0),
  running: z.int().min(0),
  concurrency: z.int().positive(),
  mine: z.array(PositionSchema),
});
export type GatewayQueueStatus = z.infer<typeof GatewayQueueSchema>;

export type GatewayProbe =
  | { kind: "gateway"; status: GatewayQueueStatus }
  /** 순번 경로가 없다(Ollama·vLLM 직접 접속) */
  | { kind: "not_gateway"; httpStatus: number }
  /** 게이트웨이지만 토큰이 없거나 틀렸다 */
  | { kind: "unauthorized"; httpStatus: number; message: string };

export interface ProbeOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export async function probeGateway(
  target: { baseUrl: string; apiKey?: string | undefined },
  options: ProbeOptions = {},
): Promise<GatewayProbe> {
  const url = `${target.baseUrl.replace(/\/+$/, "")}/queue`;
  const signals = [AbortSignal.timeout(options.timeoutMs ?? 10_000), ...(options.signal === undefined ? [] : [options.signal])];
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(url, {
      headers: { accept: "application/json", ...(target.apiKey === undefined ? {} : { authorization: `Bearer ${target.apiKey}` }) },
      signal: AbortSignal.any(signals),
    });
  } catch (error) {
    if (options.signal?.aborted === true) throw new ModelError("aborted", "취소됨");
    throw new ModelError("network", `모델 서버에 연결할 수 없습니다 (${url})`, undefined, { cause: error });
  }
  const text = await response.text().catch(() => "");
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined;
  }
  if (response.status === 401 || response.status === 403) {
    const message = (body as { error?: { message?: unknown } } | undefined)?.error?.message;
    // 직접 접속한 vLLM 의 --api-key 거부도 여기로 온다 — 어느 쪽이든 토큰 문제다
    return { kind: "unauthorized", httpStatus: response.status, message: typeof message === "string" ? message : text.slice(0, 200) };
  }
  const parsed = response.ok ? GatewayQueueSchema.safeParse(body) : undefined;
  if (parsed?.success === true) return { kind: "gateway", status: parsed.data };
  return { kind: "not_gateway", httpStatus: response.status };
}

export function describeQueue(status: GatewayQueueStatus): string[] {
  const lines = [`사용자 ${status.user} — 처리 중 ${status.running}/${status.concurrency}, 대기 ${status.waiting}건`];
  if (status.mine.length === 0) lines.push("내 요청: 없음");
  for (const p of status.mine) lines.push(p.position === 0 ? "내 요청: 처리 중" : `내 요청: 대기 순번 ${p.position} (앞에 ${p.ahead}건)`);
  return lines;
}
