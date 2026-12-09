/**
 * 등록 도구의 실행 방식 http(4단계 M25). 입력을 JSON 본문으로 설정에 적은 주소에 POST 한다.
 *
 * - 주소는 설정 값뿐이다. 리디렉션은 따르지 않는다(다른 곳으로 보내지 않게).
 * - 토큰은 비밀값 이름으로만 설정에 적고 값은 보관소(확장 SecretStorage, CLI DPAPI)에서 읽는다. 작업 로그의 마스킹 목록에 들어간다.
 * - 응답은 셸 출력과 같은 상한(앞뒤 절반)으로 자른다.
 */
import type { RegisteredToolRun } from "../config/schema.js";
import { OutputBuffer } from "../shell/runner.js";
import { fail, type ToolContext, type ToolResult } from "./types.js";

type HttpRun = Extract<RegisteredToolRun, { kind: "http" }>;

export async function runHttp(run: HttpRun, input: Readonly<Record<string, unknown>>, ctx: ToolContext): Promise<ToolResult> {
  const shell = ctx.settings.shell;
  const headers: Record<string, string> = { "content-type": "application/json", accept: "application/json, text/plain;q=0.9, */*;q=0.5" };
  if (run.secret !== undefined) {
    const token = ctx.readSecret?.(run.secret);
    if (token === undefined || token === "") return fail(`이 도구의 토큰(${run.secret})이 보관되어 있지 않습니다. 사용자에게 로그인을 부탁하라.`);
    headers["authorization"] = `Bearer ${token}`;
  }
  const timeoutMs = Math.min(run.timeoutMs ?? shell.defaultTimeoutMs, shell.maxTimeoutMs);
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = ctx.signal === undefined ? timeout : AbortSignal.any([ctx.signal, timeout]);
  const started = Date.now();
  let response: Response;
  try {
    response = await (ctx.fetch ?? fetch)(run.url, { method: "POST", headers, body: JSON.stringify(input), redirect: "manual", signal });
  } catch (error) {
    if (ctx.signal?.aborted === true) return fail("사용자가 중지했습니다");
    if (timeout.aborted) return fail(`시간 초과(${Math.round(timeoutMs / 1000)}초)로 중지했습니다`);
    return fail(`요청을 보내지 못했습니다: ${(error as Error).message}`);
  }
  if (response.status >= 300 && response.status < 400) {
    return fail(`HTTP ${response.status}: 리디렉션은 따르지 않습니다(설정에 적은 주소로만 보낸다)`);
  }
  const buffer = new OutputBuffer(shell.maxOutputBytes);
  try {
    const reader = response.body?.getReader();
    for (;;) {
      if (reader === undefined) break;
      const { done, value } = await reader.read();
      if (done) break;
      buffer.push(Buffer.from(value));
    }
  } catch (error) {
    return fail(`응답을 읽지 못했습니다: ${(error as Error).message}`);
  }
  const body = buffer.text().trimEnd();
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  return { ok: response.ok, output: `HTTP ${response.status}, ${seconds}초\n${body === "" ? "(본문 없음)" : body}` };
}
