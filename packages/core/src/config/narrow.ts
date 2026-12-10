/**
 * 워크스페이스 설정 적용(PRD 7.6, 2단계 계획 M10). 저장소에 든 설정이나 에이전트가 고친 설정으로
 * 권한이 넓어지지 않도록, 워크스페이스는 키마다 정해 둔 방향(좁히기·더하기·빼기)으로만 바꿀 수 있다.
 * 표에 없는 키는 모두 버린다(허용 목록 방식). 규칙은 이 파일 한 곳에만 둔다.
 */
import { AGENTS_MD_FILE_CHARS, AGENTS_MD_TOTAL_CHARS, type Settings, type VerifyCommand } from "./schema.js";

export interface Rejection {
  /** 점으로 이은 키(예: policy.defaultMode) */
  key: string;
  reason: string;
}

export interface WorkspaceResult {
  settings: Settings;
  /** 실제로 값을 바꾼 키 */
  applied: string[];
  rejected: Rejection[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((v) => typeof v === "string" && v !== "");
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

const verifyKey = (c: VerifyCommand): string => JSON.stringify(c);

/**
 * VS Code 설정 파일의 codeagent 부분을 객체 하나로 모은다.
 * `"codeagent": { … }` 와 `"codeagent.policy.defaultMode": …` 처럼 점으로 이은 키를 모두 받는다.
 */
export function workspaceSection(vscodeSettings: unknown): Record<string, unknown> | undefined {
  if (!isRecord(vscodeSettings)) return undefined;
  let found = false;
  const out: Record<string, unknown> = {};
  const nested = vscodeSettings["codeagent"];
  if (isRecord(nested)) {
    found = true;
    deepAssign(out, nested);
  }
  for (const [key, value] of Object.entries(vscodeSettings)) {
    if (!key.startsWith("codeagent.")) continue;
    found = true;
    const parts = key.slice("codeagent.".length).split(".");
    let target = out;
    for (const part of parts.slice(0, -1)) {
      if (!isRecord(target[part])) target[part] = {};
      target = target[part] as Record<string, unknown>;
    }
    const last = parts.at(-1);
    if (last !== undefined && last !== "") target[last] = value;
  }
  return found ? out : undefined;
}

function deepAssign(target: Record<string, unknown>, source: Record<string, unknown>): void {
  for (const [key, value] of Object.entries(source)) {
    if (isRecord(value) && isRecord(target[key])) deepAssign(target[key] as Record<string, unknown>, value);
    else target[key] = isRecord(value) ? structuredClone(value) : value;
  }
}

/** 사용자 범위 유효 설정 위에 워크스페이스 설정을 얹는다. 입력은 바꾸지 않는다. */
export function applyWorkspace(user: Settings, workspace: unknown): WorkspaceResult {
  const settings = structuredClone(user);
  const applied: string[] = [];
  const rejected: Rejection[] = [];
  const reject = (key: string, reason: string): void => {
    rejected.push({ key, reason });
  };
  if (!isRecord(workspace)) {
    if (workspace !== undefined) reject("(전체)", "객체가 아닙니다");
    return { settings, applied, rejected };
  }

  /** 숫자는 사용자 값 이하로만 */
  const lower = (key: string, value: unknown, current: number, set: (v: number) => void, allowZero = false): void => {
    const ok = allowZero ? isNonNegativeInt(value) : isPositiveInt(value);
    if (!ok || typeof value !== "number") return reject(key, allowZero ? "0 이상의 정수가 아닙니다" : "양의 정수가 아닙니다");
    if (value > current) return reject(key, `사용자 설정(${current})보다 큰 값은 쓸 수 없습니다`);
    if (value !== current) {
      set(value);
      applied.push(key);
    }
  };
  /** 목록은 더하기만 */
  const add = (key: string, value: unknown, current: string[], set: (v: string[]) => void): void => {
    if (!isStringArray(value)) return reject(key, "문자열 목록이 아닙니다");
    const extra = value.filter((v) => !current.includes(v));
    if (extra.length > 0) {
      set([...current, ...extra]);
      applied.push(key);
    }
  };
  /** 하위 키를 표로 처리하고, 표에 없는 키는 버린다 */
  const section = (prefix: string, value: unknown, handlers: Record<string, (key: string, v: unknown) => void>): void => {
    if (!isRecord(value)) return reject(prefix, "객체가 아닙니다");
    for (const [k, v] of Object.entries(value)) {
      const key = `${prefix}.${k}`;
      const handler = handlers[k];
      if (handler === undefined) reject(key, "워크스페이스에서 바꿀 수 없는 설정입니다(사용자 설정에서만)");
      else handler(key, v);
    }
  };

  for (const [top, value] of Object.entries(workspace)) {
    switch (top) {
      case "defaultModel":
        if (typeof value !== "string") reject(top, "문자열이 아닙니다");
        else if (!settings.models.some((m) => m.id === value)) reject(top, `사용자 설정에 없는 모델입니다: ${value}`);
        else if (value !== settings.defaultModel) {
          settings.defaultModel = value;
          applied.push(top);
        }
        break;

      case "policy":
        section(top, value, {
          defaultMode: (key, v) => {
            if (v !== "approve" && v !== "auto") return reject(key, "approve 또는 auto 입니다");
            if (v === "auto" && settings.policy.defaultMode !== "auto") return reject(key, "워크스페이스는 자동 모드를 켤 수 없습니다");
            if (v !== settings.policy.defaultMode) {
              settings.policy.defaultMode = v;
              applied.push(key);
            }
          },
          protectedFiles: (key, v) => add(key, v, settings.policy.protectedFiles, (x) => (settings.policy.protectedFiles = x)),
          // 허용 명령은 승인 없이 돈다 — 저장소는 빼기만 할 수 있다
          allowedCommands: (key, v) => {
            if (!isStringArray(v) && !(Array.isArray(v) && v.length === 0)) return reject(key, "문자열 목록이 아닙니다");
            const current = settings.policy.allowedCommands;
            const unknown = v.filter((c) => !current.includes(c));
            if (unknown.length > 0) reject(key, `사용자 설정에 없는 명령은 더할 수 없습니다: ${unknown.join(", ")}`);
            const kept = current.filter((c) => v.includes(c));
            if (kept.length !== current.length) {
              settings.policy.allowedCommands = kept;
              applied.push(key);
            }
          },
          allowAuto: (key, v) => {
            if (typeof v !== "boolean") return reject(key, "true 또는 false 입니다");
            if (v && !settings.policy.allowAuto) return reject(key, "워크스페이스는 자동 모드를 허용할 수 없습니다");
            if (v !== settings.policy.allowAuto) {
              settings.policy.allowAuto = v;
              applied.push(key);
            }
          },
        });
        break;

      case "allowedModels": {
        // 모델 목록은 빼기만(사용자 설정에 있는 것 중에서 고른다)
        if (!isStringArray(value) || value.length === 0) {
          reject(top, "비지 않은 문자열 목록이 아닙니다");
          break;
        }
        const unknown = value.filter((id) => !user.models.some((m) => m.id === id));
        if (unknown.length > 0) reject(top, `사용자 설정에 없는 모델: ${unknown.join(", ")}`);
        const kept = settings.models.filter((m) => value.includes(m.id));
        if (kept.length === 0) break;
        if (kept.length !== settings.models.length) {
          settings.models = kept;
          applied.push(top);
        }
        break;
      }

      case "files": {
        const files = settings.files;
        section(top, value, {
          ignore: (key, v) => add(key, v, files.ignore, (x) => (files.ignore = x)),
          searchExclude: (key, v) => add(key, v, files.searchExclude, (x) => (files.searchExclude = x)),
          forbiddenNames: (key, v) => add(key, v, files.forbiddenNames, (x) => (files.forbiddenNames = x)),
          forbiddenPaths: (key, v) => add(key, v, files.forbiddenPaths, (x) => (files.forbiddenPaths = x)),
          maxReadLines: (key, v) => lower(key, v, files.maxReadLines, (x) => (files.maxReadLines = x)),
          maxFileBytes: (key, v) => lower(key, v, files.maxFileBytes, (x) => (files.maxFileBytes = x)),
          maxSearchResults: (key, v) => lower(key, v, files.maxSearchResults, (x) => (files.maxSearchResults = x)),
          // 새 파일의 형식은 권한과 무관하다(프로젝트 관례를 따르게)
          newFileEncoding: (key, v) => {
            if (v !== "utf8" && v !== "utf8-bom" && v !== "cp949") return reject(key, "utf8·utf8-bom·cp949 중 하나입니다");
            if (v !== files.newFileEncoding) {
              files.newFileEncoding = v;
              applied.push(key);
            }
          },
          newFileEol: (key, v) => {
            if (v !== "lf" && v !== "crlf") return reject(key, "lf 또는 crlf 입니다");
            if (v !== files.newFileEol) {
              files.newFileEol = v;
              applied.push(key);
            }
          },
        });
        break;
      }

      case "shell": {
        const shell = settings.shell;
        section(top, value, {
          defaultTimeoutMs: (key, v) => lower(key, v, shell.defaultTimeoutMs, (x) => (shell.defaultTimeoutMs = x)),
          maxTimeoutMs: (key, v) => lower(key, v, shell.maxTimeoutMs, (x) => (shell.maxTimeoutMs = x)),
          maxOutputBytes: (key, v) => lower(key, v, shell.maxOutputBytes, (x) => (shell.maxOutputBytes = x)),
          envAllow: (key, v) => {
            if (!isStringArray(v)) return reject(key, "문자열 목록이 아닙니다");
            const lowerSet = new Set(v.map((n) => n.toLowerCase()));
            const unknown = v.filter((n) => !shell.envAllow.some((a) => a.toLowerCase() === n.toLowerCase()));
            if (unknown.length > 0) reject(key, `사용자 설정에 없는 환경변수는 넘길 수 없습니다: ${unknown.join(", ")}`);
            const kept = shell.envAllow.filter((a) => lowerSet.has(a.toLowerCase()));
            if (kept.length !== shell.envAllow.length) {
              shell.envAllow = kept;
              applied.push(key);
            }
          },
        });
        if (shell.defaultTimeoutMs > shell.maxTimeoutMs) shell.defaultTimeoutMs = shell.maxTimeoutMs;
        break;
      }

      case "timeouts": {
        const t = settings.timeouts;
        section(top, value, {
          connectMs: (key, v) => lower(key, v, t.connectMs, (x) => (t.connectMs = x)),
          idleMs: (key, v) => lower(key, v, t.idleMs, (x) => (t.idleMs = x)),
          queueMs: (key, v) => lower(key, v, t.queueMs, (x) => (t.queueMs = x)),
          firstTokenMs: (key, v) => lower(key, v, t.firstTokenMs, (x) => (t.firstTokenMs = x)),
          totalMs: (key, v) => lower(key, v, t.totalMs, (x) => (t.totalMs = x)),
        });
        break;
      }

      case "retry": {
        const r = settings.retry;
        section(top, value, {
          attempts: (key, v) => lower(key, v, r.attempts, (x) => (r.attempts = x)),
        });
        break;
      }

      case "agentsMd": {
        // 원문 그대로 둘 절은 더하기만(요약되는 규칙이 줄고, 보호 파일이 늘어나는 쪽).
        // 규칙 후보 거르기 표현·자동 반영(M30)은 표에 없다 — 저장소가 규칙 자동 반영을 켜지 못한다
        const a = settings.agentsMd;
        section(top, value, {
          keepHeadings: (key, v) => add(key, v, a.keepHeadings, (x) => (a.keepHeadings = x)),
        });
        break;
      }

      case "tools": {
        // 도구 등록·등급은 사용자 범위에만(4단계 M25). 워크스페이스는 끄는 목록에 더하기만 한다
        const t = settings.tools;
        section(top, value, {
          disabled: (key, v) => add(key, v, t.disabled, (x) => (t.disabled = x)),
        });
        break;
      }

      case "mcp": {
        // MCP 서버 등록·실행 명령·등급은 사용자 범위에만(4단계 M26). 워크스페이스는 끄는 목록에 더하기만 한다
        const m = settings.mcp;
        section(top, value, {
          disabled: (key, v) => add(key, v, m.disabled, (x) => (m.disabled = x)),
        });
        break;
      }

      case "vcs":
        // SVN 서버 조회는 끄기만(PRD 15.9). 실행 파일·잠금 재시도는 사용자 범위에만
        section(top, value, {
          svnServerQueries: (key, v) => {
            if (typeof v !== "boolean") return reject(key, "true 또는 false 입니다");
            if (v && !settings.vcs.svnServerQueries) return reject(key, "워크스페이스는 SVN 서버 조회를 켤 수 없습니다");
            if (v !== settings.vcs.svnServerQueries) {
              settings.vcs.svnServerQueries = v;
              applied.push(key);
            }
          },
        });
        break;

      case "commercial":
        // 상용 모델은 끄기만(5단계 M32). 허용 프로젝트 목록은 사용자 범위에만 — 저장소가 스스로를 허용하지 못한다
        section(top, value, {
          enabled: (key, v) => {
            if (typeof v !== "boolean") return reject(key, "true 또는 false 입니다");
            if (v && !settings.commercial.enabled) return reject(key, "워크스페이스는 상용 모델을 켤 수 없습니다");
            if (v !== settings.commercial.enabled) {
              settings.commercial.enabled = v;
              applied.push(key);
            }
          },
        });
        break;

      case "lsp": {
        // 편집 뒤 진단은 권한이 아니라 되돌림이라 켜고 끄기를 모두 받는다(4단계 M27). 대기·상한은 사용자 범위에만
        const l = settings.lsp;
        section(top, value, {
          diagnosticsAfterEdit: (key, v) => {
            if (typeof v !== "boolean") return reject(key, "true 또는 false 입니다");
            if (v !== l.diagnosticsAfterEdit) {
              l.diagnosticsAfterEdit = v;
              applied.push(key);
            }
          },
        });
        break;
      }

      case "profiles":
        if (!isRecord(value)) {
          reject(top, "객체가 아닙니다");
          break;
        }
        for (const [name, profileValue] of Object.entries(value)) {
          const profile = settings.profiles[name];
          if (profile === undefined) {
            reject(`${top}.${name}`, "사용자 설정에 없는 프로필입니다");
            continue;
          }
          section(`${top}.${name}`, profileValue, {
            contextBudget: (key, v) => lower(key, v, profile.contextBudget, (x) => (profile.contextBudget = x)),
            maxSteps: (key, v) => lower(key, v, profile.maxSteps, (x) => (profile.maxSteps = x)),
            toolCallRetries: (key, v) => lower(key, v, profile.toolCallRetries, (x) => (profile.toolCallRetries = x), true),
            verifyRetries: (key, v) => lower(key, v, profile.verifyRetries, (x) => (profile.verifyRetries = x), true),
            agentsMdFileChars: (key, v) =>
              lower(key, v, profile.agentsMdFileChars ?? AGENTS_MD_FILE_CHARS, (x) => (profile.agentsMdFileChars = x)),
            agentsMdTotalChars: (key, v) =>
              lower(key, v, profile.agentsMdTotalChars ?? AGENTS_MD_TOTAL_CHARS, (x) => (profile.agentsMdTotalChars = x)),
          });
        }
        break;

      case "languages":
        if (!isRecord(value)) {
          reject(top, "객체가 아닙니다");
          break;
        }
        for (const [name, languageValue] of Object.entries(value)) {
          const language = settings.languages[name];
          if (language === undefined) {
            reject(`${top}.${name}`, "사용자 설정에 없는 언어 프로필입니다");
            continue;
          }
          section(`${top}.${name}`, languageValue, {
            protectedFiles: (key, v) => add(key, v, language.protectedFiles, (x) => (language.protectedFiles = x)),
            // 내장 검사기도 빼기만(4단계 M28)
            verifyCheckers: (key, v) => {
              const current = language.verifyCheckers ?? [];
              if (!isStringArray(v) && !(Array.isArray(v) && v.length === 0)) return reject(key, "문자열 목록이 아닙니다");
              const unknown = v.filter((c) => !(current as string[]).includes(c));
              if (unknown.length > 0) reject(key, `사용자 설정에 없는 검사기는 더할 수 없습니다: ${unknown.join(", ")}`);
              const kept = current.filter((c) => v.includes(c));
              if (kept.length !== current.length) {
                language.verifyCheckers = kept;
                applied.push(key);
              }
            },
            // 검증 명령은 승인 없이 돈다 — 저장소는 빼기만 할 수 있다
            verifyCommands: (key, v) => {
              if (!Array.isArray(v)) return reject(key, "목록이 아닙니다");
              const wanted = new Set(v.map((c) => JSON.stringify(c)));
              const unknown = v.filter((c) => !language.verifyCommands.some((u) => verifyKey(u) === JSON.stringify(c)));
              if (unknown.length > 0) {
                reject(key, `사용자 설정에 없는 검증 명령은 더할 수 없습니다: ${unknown.map((c) => JSON.stringify(c)).join(", ")}`);
              }
              const kept = language.verifyCommands.filter((c) => wanted.has(verifyKey(c)));
              if (kept.length !== language.verifyCommands.length) {
                language.verifyCommands = kept;
                applied.push(key);
              }
            },
          });
        }
        break;

      default:
        reject(top, "워크스페이스에서 바꿀 수 없는 설정입니다(사용자 설정에서만)");
    }
  }
  // 좁힌 결과끼리 맞춘다: 빠진 기본 모델은 남은 첫 모델로, 자동 모드를 끄면 기본 모드도 승인 모드로
  if (!settings.models.some((m) => m.id === settings.defaultModel)) {
    const first = settings.models[0];
    if (first !== undefined) {
      settings.defaultModel = first.id;
      if (!applied.includes("defaultModel")) applied.push("defaultModel");
    }
  }
  if (!settings.policy.allowAuto && settings.policy.defaultMode === "auto") {
    settings.policy.defaultMode = "approve";
    if (!applied.includes("policy.defaultMode")) applied.push("policy.defaultMode");
  }
  return { settings, applied, rejected };
}
