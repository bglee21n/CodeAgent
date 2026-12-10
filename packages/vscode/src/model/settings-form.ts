/**
 * 설정 화면(3단계 계획 M22)의 입력 변환·묶음·웹뷰 메시지 — VS Code 없이 시험한다.
 * 값을 고를 수 있는지·넓히는지는 코어가 판단한다(config/validate). 여기서는 글 ↔ 값 변환만 한다.
 */
import type { SettingField, SettingScope } from "@codeagent/protocol";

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
  | { type: "reset"; key: string }
  | { type: "openFile" }
  | { type: "login"; model: string }
  | { type: "logout"; secret: string }
  | { type: "editTemplate"; name: string; kind?: "nexacro-pattern" }
  | { type: "initAgentsMd" };

export function isFromSettings(value: unknown): value is FromSettings {
  return typeof value === "object" && value !== null && typeof (value as { type?: unknown }).type === "string";
}
