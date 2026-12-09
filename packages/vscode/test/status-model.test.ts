import type { SettingsSummary } from "@codeagent/protocol";
import { describe, expect, it } from "vitest";
import { effective, modeItems, modelItems, reasoningItems, statusView } from "../src/model/status-model.js";

const settings = (over: Partial<SettingsSummary> = {}): SettingsSummary => ({
  models: [
    { id: "local-gemma", model: "gemma", profile: "gemma-small", external: false, reasoningLevels: ["off", "low", "medium", "high"], defaultReasoning: "off" },
    { id: "plain", label: "추론 없는 모델", model: "x", profile: "plain", external: false, reasoningLevels: ["off"], defaultReasoning: "off" },
  ],
  defaultModel: "local-gemma",
  defaultMode: "approve",
  allowedModes: ["approve", "auto"],
  ...over,
});

describe("상태바 목록", () => {
  it("모드 목록은 코어가 허용한 모드만(신뢰하지 않음·워크스페이스가 막음)", () => {
    expect(modeItems(settings()).map((i) => i.value)).toEqual(["approve", "auto"]);
    expect(modeItems(settings({ allowedModes: ["approve"] })).map((i) => i.value)).toEqual(["approve"]);
    expect(modeItems(settings(), { mode: "auto" }).find((i) => i.picked)?.value).toBe("auto");
  });

  it("모델 목록은 코어가 보낸(워크스페이스가 좁힌) 모델만, 고른 것·기본 표시", () => {
    const narrowed = settings({ models: settings().models.slice(1), defaultModel: "plain" });
    expect(modelItems(narrowed).map((i) => i.value)).toEqual(["plain"]);
    const items = modelItems(settings(), { model: "plain" });
    expect(items.map((i) => [i.label, i.description, i.picked])).toEqual([
      ["local-gemma", "기본", false],
      ["추론 없는 모델", "지금", true],
    ]);
  });

  it("추론 강도는 지금 모델의 프로필이 지원하는 것만", () => {
    expect(reasoningItems(settings()).map((i) => i.value)).toEqual(["off", "low", "medium", "high"]);
    expect(reasoningItems(settings(), { model: "plain" }).map((i) => i.value)).toEqual(["off"]);
    expect(reasoningItems(settings(), { reasoning: "high" }).find((i) => i.picked)?.value).toBe("high");
  });

  it("범위 밖이 된 선택(자동 모드가 막힘, 모델이 모르는 강도)은 기본값으로 보인다", () => {
    expect(effective(settings({ allowedModes: ["approve"] }), { mode: "auto" }).mode).toBe("approve");
    expect(effective(settings(), { model: "plain", reasoning: "high" }).reasoning).toBe("off");
    expect(effective(settings(), { model: "빠진-모델" }).model?.id).toBe("local-gemma");
  });
});

describe("상태바 글", () => {
  const base = { trusted: true, core: "ready" as const, busy: false };

  it("코어를 띄우기 전에는 항목 하나", () => {
    const view = statusView({ ...base, core: "stopped" });
    expect(view.mode?.text).toContain("CodeAgent");
    expect(view.model).toBeUndefined();
    expect(view.queue).toBeUndefined();
  });

  it("모드·모델·추론 강도. 추론 강도를 고를 수 없는 모델이면 숨긴다", () => {
    const view = statusView({ ...base, settings: settings(), selection: { mode: "auto", reasoning: "medium" } });
    expect(view.mode?.text).toBe("$(zap) 자동");
    expect(view.model?.text).toBe("$(server) local-gemma");
    expect(view.reasoning?.text).toBe("$(lightbulb) 보통");
    expect(statusView({ ...base, settings: settings(), selection: { model: "plain" } }).reasoning).toBeUndefined();
  });

  it("대기 순번: 작업 중 순번, 게이트웨이면 조회 항목, 로컬 모델이면 숨김", () => {
    expect(statusView({ ...base, settings: settings(), busy: true, queue: { position: 2, ahead: 1 }, gateway: "gateway" }).queue).toMatchObject({ text: "$(watch) 대기 2번째", warn: true });
    expect(statusView({ ...base, settings: settings(), gateway: "gateway" }).queue?.text).toBe("$(pulse) 대기열");
    expect(statusView({ ...base, settings: settings(), gateway: "unreachable" }).queue?.warn).toBe(true);
    expect(statusView({ ...base, settings: settings(), gateway: "not_gateway" }).queue).toBeUndefined();
    expect(statusView({ ...base, settings: settings() }).queue).toBeUndefined();
  });

  it("신뢰하지 않은 폴더면 모드 설명에 읽기 전용", () => {
    expect(statusView({ ...base, trusted: false, settings: settings({ allowedModes: ["approve"] }) }).mode?.tooltip).toContain("읽기 전용");
  });
});
