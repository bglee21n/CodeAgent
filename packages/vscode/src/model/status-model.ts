/**
 * 상태바(3단계 계획 M21)의 글과 빠른 선택 목록 — VS Code 없이 시험한다.
 * 목록은 코어가 보낸 설정 요약(이미 워크스페이스가 좁힌 것)과 allowedModes 만 보인다. 고른 값은 코어가 다시 확인한다.
 */
import type { Mode, ModelSummary, QueueStatusResult, ReasoningLevel, SessionSelection, SettingsSummary } from "@codeagent/protocol";

export const MODE_LABEL: Record<Mode, string> = { approve: "승인", auto: "자동" };
export const REASONING_LABEL: Record<ReasoningLevel, string> = { off: "끔", low: "낮음", medium: "보통", high: "높음" };

/**
 * 자동 모드로 바꿀 때의 확인 문구(PRD 7.4 "자동 모드를 켤 때 한 번 알린다").
 * 코어의 AUTO_MODE_NOTICE 와 같은 뜻 — 확장은 코어 값을 import 하지 않으므로 글을 따로 둔다.
 */
export const AUTO_MODE_CONFIRM =
  "자동 모드에서는 일반 파일 수정을 묻지 않고 진행한 뒤 diff 로 보고합니다. 검증 명령(테스트·빌드·린트)도 자동으로 실행되므로, 에이전트가 고친 테스트 코드가 사람의 확인 없이 실행됩니다. 보호 파일 수정, 그 밖의 명령, 삭제·원격 반영은 계속 승인을 받습니다. 이 선택은 이 창에서만 유지되고 설정 파일은 바뀌지 않습니다.";

export interface Effective {
  mode: Mode;
  model?: ModelSummary;
  reasoning?: ReasoningLevel;
}

/** 세션 선택 → 설정 기본값 순서로 지금 쓰일 값 */
export function effective(settings: SettingsSummary, selection: SessionSelection = {}): Effective {
  const model = settings.models.find((m) => m.id === (selection.model ?? settings.defaultModel)) ?? settings.models[0];
  const mode = selection.mode !== undefined && settings.allowedModes.includes(selection.mode) ? selection.mode : settings.allowedModes.includes(settings.defaultMode) ? settings.defaultMode : "approve";
  const reasoning = selection.reasoning !== undefined && model?.reasoningLevels.includes(selection.reasoning) === true ? selection.reasoning : model?.defaultReasoning;
  return { mode, ...(model === undefined ? {} : { model }), ...(reasoning === undefined ? {} : { reasoning }) };
}

export interface PickItem<T> {
  value: T;
  label: string;
  description?: string;
  detail?: string;
  picked: boolean;
}

export function modeItems(settings: SettingsSummary, selection?: SessionSelection): PickItem<Mode>[] {
  const now = effective(settings, selection).mode;
  return settings.allowedModes.map((mode) => ({
    value: mode,
    label: MODE_LABEL[mode],
    picked: mode === now,
    ...(mode === now ? { description: "지금" } : {}),
    detail: mode === "approve" ? "파일 수정·명령마다 승인을 받는다" : "일반 파일 수정은 진행 뒤 diff 로 보고한다",
  }));
}

export function modelItems(settings: SettingsSummary, selection?: SessionSelection): PickItem<string>[] {
  const now = effective(settings, selection).model?.id;
  return settings.models.map((m) => ({
    value: m.id,
    label: m.label ?? m.id,
    description: [m.id === now ? "지금" : undefined, m.id === settings.defaultModel ? "기본" : undefined].filter((x) => x !== undefined).join(" · "),
    detail: `${m.model} · 프로필 ${m.profile}`,
    picked: m.id === now,
  }));
}

/** 지금 모델의 프로필이 지원하는 강도만 */
export function reasoningItems(settings: SettingsSummary, selection?: SessionSelection): PickItem<ReasoningLevel>[] {
  const now = effective(settings, selection);
  const levels = now.model?.reasoningLevels ?? [];
  return levels.map((level) => ({
    value: level,
    label: REASONING_LABEL[level],
    picked: level === now.reasoning,
    ...(level === now.model?.defaultReasoning ? { description: level === now.reasoning ? "지금 · 프로필 기본" : "프로필 기본" } : level === now.reasoning ? { description: "지금" } : {}),
  }));
}

export interface StatusView {
  /** undefined 면 숨김 */
  mode?: { text: string; tooltip: string };
  model?: { text: string; tooltip: string };
  reasoning?: { text: string; tooltip: string };
  queue?: { text: string; tooltip: string; warn: boolean };
}

export interface StatusInput {
  settings?: SettingsSummary;
  selection?: SessionSelection;
  trusted: boolean;
  core: "stopped" | "starting" | "ready" | "error";
  busy: boolean;
  /** 작업 중 model_queue 이벤트 */
  queue?: { position: number; ahead: number };
  /** 마지막 queue/status 결과의 종류(없으면 아직 모른다) */
  gateway?: QueueStatusResult["kind"];
}

export function statusView(input: StatusInput): StatusView {
  if (input.settings === undefined) {
    // 코어를 아직 띄우지 않았다 — 누르면 띄우고 고른다
    const text = input.core === "starting" ? "$(sync~spin) CodeAgent" : input.core === "error" ? "$(error) CodeAgent" : "$(hubot) CodeAgent";
    return { mode: { text, tooltip: "CodeAgent — 눌러 모드를 고릅니다(코어를 시작합니다)" } };
  }
  const now = effective(input.settings, input.selection);
  const view: StatusView = {
    mode: {
      text: `${now.mode === "auto" ? "$(zap)" : "$(shield)"} ${MODE_LABEL[now.mode]}`,
      tooltip: input.trusted
        ? input.settings.allowedModes.includes("auto")
          ? "CodeAgent 모드 — 눌러 바꿉니다(이 창에서만)"
          : "CodeAgent 모드 — 설정이 자동 모드를 막았습니다"
        : "CodeAgent 모드 — 신뢰하지 않은 폴더라 읽기 전용입니다",
    },
  };
  if (now.model !== undefined) {
    view.model = { text: `$(server) ${now.model.label ?? now.model.id}`, tooltip: `CodeAgent 모델 — ${now.model.model}. 눌러 바꿉니다(이 창에서만)` };
    if (now.model.reasoningLevels.length > 1 && now.reasoning !== undefined) {
      view.reasoning = { text: `$(lightbulb) ${REASONING_LABEL[now.reasoning]}`, tooltip: "CodeAgent 추론 강도 — 눌러 바꿉니다(이 창에서만)" };
    }
  }
  if (input.queue !== undefined) {
    view.queue = { text: `$(watch) 대기 ${input.queue.position}번째`, tooltip: `모델 대기 중 — 앞에 ${input.queue.ahead}건`, warn: true };
  } else if (input.gateway === "gateway") {
    view.queue = { text: "$(pulse) 대기열", tooltip: "게이트웨이 대기 현황 — 눌러 한 번 조회합니다", warn: false };
  } else if (input.gateway === "unauthorized" || input.gateway === "unreachable") {
    view.queue = { text: "$(warning) 게이트웨이", tooltip: "게이트웨이에 접속하지 못했습니다 — 눌러 다시 조회합니다", warn: true };
  }
  // not_gateway(로컬 Ollama 등)·아직 모름: 순번 항목을 숨긴다
  return view;
}
