/**
 * 등록 도구(4단계 M25, PRD 7.3). 사용자 설정의 tools.registered 를 에이전트 도구(AgentTool)로 바꾼다.
 *
 * - 등급은 등록 때 선언한 값을 그대로 쓰고, 정책 엔진의 표(PRD 15.3)가 모드별 동작을 정한다. 도구 종류별 예외 분기는 없다.
 * - approval: always 는 승인을 더하기만 한다(Classification.alwaysAsk).
 * - 실행 방식 command 는 셸 문자열을 조립하지 않는다 — 입력 값 하나가 늘 인자 하나다(command-tool.ts).
 * - 실행 방식 http 는 설정에 적은 주소로만 보낸다(입력으로 주소를 바꿀 수 없다, 리디렉션을 따르지 않는다).
 * - 도구 결과는 모델에 돌려주는 신뢰하지 않는 글이다. 출력 상한을 지나고, 규칙 후보의 원천이 되지 않는다.
 */
import { z } from "zod";
import type { RegisteredTool, Settings, ToolParameter } from "../config/schema.js";
import { runCommandLine } from "./command-tool.js";
import { runHttp } from "./http-tool.js";
import type { AgentTool } from "./types.js";

/** 인자 정의 → zod(모델에 싣는 형식과 검증이 내장 도구와 같은 길을 탄다) */
export function parameterSchema(parameters: Readonly<Record<string, ToolParameter>>): z.ZodType<Record<string, unknown>> {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, p] of Object.entries(parameters)) {
    let schema: z.ZodType =
      p.type === "string"
        ? p.enum === undefined
          ? z.string()
          : z.enum(p.enum as [string, ...string[]])
        : p.type === "number"
          ? z.number()
          : p.type === "integer"
            ? z.int()
            : z.boolean();
    if (p.description !== undefined) schema = schema.describe(p.description);
    shape[name] = p.required === false ? schema.optional() : schema;
  }
  return z.strictObject(shape) as z.ZodType<Record<string, unknown>>;
}

export function toAgentTool(def: RegisteredTool): AgentTool<Record<string, unknown>> {
  const kind = def.run.kind === "command" ? "명령" : "HTTP";
  return {
    name: def.name,
    description: def.description,
    input: parameterSchema(def.parameters),
    classify() {
      return {
        grade: def.grade,
        reason: `등록 도구(${kind})${def.approval === "always" ? " — 늘 승인" : ""}`,
        ...(def.approval === "always" ? { alwaysAsk: true } : {}),
      };
    },
    run(input, ctx) {
      return def.run.kind === "command" ? runCommandLine(def.run, input, ctx) : runHttp(def.run, input, ctx);
    },
  };
}

/**
 * 이 작업에 실을 등록 도구. 끈 도구(tools.disabled — 워크스페이스가 더할 수 있다)는 뺀다.
 * 신뢰하지 않은 폴더에서도 싣는다 — read 가 아닌 호출은 정책 엔진이 읽기 전용으로 거부한다(PRD 7.6).
 */
export function registeredTools(settings: Settings): AgentTool[] {
  const disabled = new Set(settings.tools.disabled);
  return settings.tools.registered.filter((t) => !disabled.has(t.name)).map((t) => toAgentTool(t) as AgentTool);
}

/** 등록 도구가 쓰는 비밀값 이름(확장이 secret/get 으로 미리 넘긴다) */
export function registeredSecretNames(settings: Settings): string[] {
  return [...new Set(settings.tools.registered.flatMap((t) => (t.run.kind === "http" && t.run.secret !== undefined ? [t.run.secret] : [])))];
}
