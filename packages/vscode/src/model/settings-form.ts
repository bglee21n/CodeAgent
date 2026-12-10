/**
 * 설정 화면(3단계 계획 M22)의 입력 변환·묶음·웹뷰 메시지 — VS Code 없이 시험한다.
 * 값을 고를 수 있는지·넓히는지는 코어가 판단한다(config/validate). 여기서는 글 ↔ 값 변환만 한다.
 */
import type { Grade, McpTestResult, Mode, ModelCheckResult, PolicyAction, ProjectStatusResult, SettingField, SettingScope, UsageSummaryResult } from "@codeagent/protocol";
import type { DisplayPrefs } from "./messages.js";

/** 설정 화면 탭(UI 설정 2단계) */
export type SettingsTab = "models" | "approval" | "files" | "rules" | "connection" | "usage" | "advanced";
export const TABS: ReadonlyArray<{ id: SettingsTab; label: string }> = [
  { id: "models", label: "모델" },
  { id: "approval", label: "승인과 도구" },
  { id: "files", label: "파일과 명령" },
  { id: "rules", label: "규칙" },
  { id: "connection", label: "연결" },
  { id: "usage", label: "사용량" },
  { id: "advanced", label: "고급" },
];
const TAB_OF: Record<string, SettingsTab> = {
  defaultModel: "models",
  allowedModels: "models",
  routing: "models",
  commercial: "models",
  policy: "approval",
  tools: "approval",
  mcp: "approval",
  files: "files",
  shell: "files",
  checkpoint: "files",
  vcs: "files",
  agentsMd: "rules",
  timeouts: "connection",
  retry: "connection",
  lsp: "connection",
};

/** 키가 놓일 탭(모델 연결 JSON·프로필·언어 등 깊은 객체는 고급) */
export function tabOf(key: string): SettingsTab {
  return TAB_OF[key.split(".")[0] ?? key] ?? "advanced";
}

/** 모델 카드 한 장(사용자 설정의 모델 연결 + 화면 정보) */
export interface ModelCard {
  id: string;
  label?: string;
  model: string;
  baseUrl: string;
  api: string;
  external: boolean;
  profile?: string;
  contextBudget?: number;
  /** "입력 3 · 출력 15 USD / 1M 토큰" */
  cost?: string;
  secret?: string;
  secretStored?: boolean;
  isDefault: boolean;
  isPlan: boolean;
  /** 상용 허용 정책으로 지금 쓸 수 없다 */
  blocked: boolean;
}

/** 모델 연결의 단가 → 한 줄 */
export function describeCost(cost: unknown): string | undefined {
  if (typeof cost !== "object" || cost === null) return undefined;
  const c = cost as { currency?: unknown; inputPer1M?: unknown; outputPer1M?: unknown; cachedInputPer1M?: unknown };
  if (typeof c.currency !== "string" || typeof c.inputPer1M !== "number" || typeof c.outputPer1M !== "number") return undefined;
  const cached = typeof c.cachedInputPer1M === "number" ? ` · 캐시 ${c.cachedInputPer1M}` : "";
  return `입력 ${c.inputPer1M} · 출력 ${c.outputPer1M}${cached} ${c.currency} / 1M 토큰`;
}

/** 목록 칸의 글 ↔ 집합 — 켜고 끄는 단추(끌 도구·끌 MCP 서버)가 쓴다 */
export function toggleInList(text: string, item: string, on: boolean): string {
  const items = text.split("\n").map((l) => l.trim()).filter((l) => l !== "");
  const next = on ? items.filter((x) => x !== item) : items.includes(item) ? items : [...items, item];
  return next.join("\n");
}

/** 등록 도구·MCP 서버 이름(설정 값에서) */
export function namesOf(value: unknown, prop: "name" | "id"): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((v) => (typeof v === "object" && v !== null ? (v as Record<string, unknown>)[prop] : undefined)).filter((x): x is string => typeof x === "string");
}

export const GROUP_LABEL: Record<string, string> = {
  defaultModel: "모델",
  allowedModels: "모델",
  models: "모델",
  routing: "모델",
  profiles: "모델 프로필",
  policy: "승인 정책",
  files: "파일",
  shell: "셸 명령",
  timeouts: "시간 제한",
  retry: "다시 시도",
  checkpoint: "체크포인트",
  vcs: "형상 관리",
  agentsMd: "AGENTS.md",
  tools: "도구",
  mcp: "MCP 서버",
  lsp: "편집기 언어 기능",
  commercial: "외부(상용) 모델",
  languages: "언어 프로필",
};

/** 검색: 키·이름·설명에 모든 낱말이 들어 있다 */
export function matchesQuery(field: Pick<SettingField, "key" | "label" | "description">, query: string): boolean {
  const words = query.trim().toLowerCase().split(/\s+/).filter((w) => w !== "");
  if (words.length === 0) return true;
  const hay = `${field.key} ${field.label ?? ""} ${field.description ?? ""} ${groupOf(field.key)}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

export const SOURCE_LABEL: Record<SettingField["source"], string> = { default: "기본값", user: "사용자", workspace: "워크스페이스" };

export function groupOf(key: string): string {
  const top = key.split(".")[0] ?? key;
  return GROUP_LABEL[top] ?? top;
}

/** 화면 순서대로 묶는다(GROUP_LABEL 순서, 모르는 것은 뒤) */
export function groupFields(fields: readonly SettingField[]): Array<{ group: string; fields: SettingField[] }> {
  const order = [...new Set(Object.values(GROUP_LABEL))];
  const map = new Map<string, SettingField[]>();
  for (const f of fields) {
    const g = groupOf(f.key);
    map.set(g, [...(map.get(g) ?? []), f]);
  }
  return [...map.entries()]
    .sort(([a], [b]) => (order.indexOf(a) < 0 ? 99 : order.indexOf(a)) - (order.indexOf(b) < 0 ? 99 : order.indexOf(b)))
    .map(([group, list]) => ({ group, fields: list }));
}

/** 입력 칸에 넣을 글 */
export function formatValue(field: Pick<SettingField, "kind">, value: unknown): string {
  if (value === undefined) return "";
  switch (field.kind) {
    case "list":
      return Array.isArray(value) ? value.map(String).join("\n") : "";
    case "json":
      return JSON.stringify(value, null, 2);
    default:
      return String(value);
  }
}

export type Parsed = { ok: true; value: unknown } | { ok: false; error: string };

/** 입력 글 → 값(모양만 본다. 범위·좁히기는 코어가 본다) */
export function parseInput(field: Pick<SettingField, "kind" | "options">, text: string): Parsed {
  const t = text.trim();
  switch (field.kind) {
    case "boolean":
      if (t === "true" || t === "false") return { ok: true, value: t === "true" };
      return { ok: false, error: "true 또는 false 입니다" };
    case "number": {
      if (!/^-?\d+(\.\d+)?$/.test(t)) return { ok: false, error: "숫자가 아닙니다" };
      return { ok: true, value: Number(t) };
    }
    case "enum":
      if (field.options !== undefined && !field.options.includes(t)) return { ok: false, error: `${field.options.join("·")} 중 하나입니다` };
      return { ok: true, value: t };
    case "list":
      return {
        ok: true,
        value: text
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l !== ""),
      };
    case "json":
      try {
        return { ok: true, value: JSON.parse(text) as unknown };
      } catch (error) {
        return { ok: false, error: `JSON 형식이 아닙니다: ${error instanceof Error ? error.message : String(error)}` };
      }
    default:
      return t === "" ? { ok: false, error: "비어 있습니다" } : { ok: true, value: t };
  }
}

/** 이 범위에서 고칠 수 있는가(워크스페이스는 신뢰한 폴더에서 코어가 받는 키만) */
export function editableIn(field: SettingField, scope: SettingScope, trusted: boolean): boolean {
  return scope === "user" ? field.userEditable : trusted && field.workspaceEditable;
}

/** 범위에 적힌 값(없으면 undefined — 아래 층 값을 쓴다) */
export function scopeValue(field: SettingField, scope: SettingScope): unknown {
  return scope === "user" ? field.userValue : field.workspaceValue;
}

export interface LoginInfo {
  model: string;
  label: string;
  secret: string;
  stored: boolean;
}

export interface TemplateRow {
  name: string;
  overridden: boolean;
}

/** 확장 → 설정 웹뷰 */
export interface ToSettings {
  type: "state";
  folder: string;
  scope: SettingScope;
  trusted: boolean;
  userFile: string;
  workspaceFile: string;
  fields: SettingField[];
  logins: LoginInfo[];
  templates: TemplateRow[];
  /** 넥사크로 패턴 템플릿(M29) */
  patterns: (TemplateRow & { title: string })[];
  /** UI 설정 2단계: 모델 카드·연결 확인·등급 표·사용량·이 폴더 경로 */
  models?: ModelCard[];
  checks?: Record<string, ModelCheckResult | { running: true }>;
  policy?: Record<Grade, Record<Mode, PolicyAction>>;
  usage?: UsageSummaryResult;
  folderPath?: string;
  /** 모델 추가 칸의 오류 */
  formError?: string;
  /** UI 설정 3단계: AGENTS.md 계층·넥사크로 색인, MCP 시험, 게이트웨이 대기열, 화면 표시 */
  project?: ProjectStatusResult;
  mcp?: McpTestResult | { running: true };
  queues?: Record<string, string[] | { running: true }>;
  display?: DisplayPrefs;
  /** 마지막 저장 결과(키 → 문제) */
  issues: Record<string, string[]>;
  /** 방금 저장한 키(웹뷰가 고치던 글을 버린다) */
  saved?: string[];
  error?: string;
}

/** 확장 → 설정 웹뷰: 고치는 중인 값의 검증 결과(화면 전체를 다시 그리지 않는다) */
export interface SettingsValidation {
  type: "validation";
  key: string;
  issues: string[];
}

/** 설정 웹뷰 → 확장 */
export type FromSettings =
  | { type: "ready" }
  | { type: "scope"; scope: SettingScope }
  | { type: "save"; key: string; text: string }
  /** 아래 저장 막대: 고친 키를 한 번에 */
  | { type: "saveAll"; items: Array<{ key: string; text: string }> }
  /** 고치는 중 검증(저장하지 않는다) */
  | { type: "validate"; key: string; text: string }
  | { type: "checkModel"; id: string }
  | { type: "removeModel"; id: string }
  | { type: "addModel"; api: "openai" | "anthropic"; baseUrl: string; model: string; id: string; external: boolean; cost: string }
  | { type: "usage"; month: string }
  | { type: "openAgentsMd"; file: string }
  | { type: "mcpTest" }
  | { type: "queue"; model: string }
  | { type: "display"; display: DisplayPrefs }
  | { type: "reset"; key: string }
  | { type: "openFile" }
  | { type: "login"; model: string }
  | { type: "logout"; secret: string }
  | { type: "editTemplate"; name: string; kind?: "nexacro-pattern" }
  | { type: "initAgentsMd" };

export function isFromSettings(value: unknown): value is FromSettings {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}
