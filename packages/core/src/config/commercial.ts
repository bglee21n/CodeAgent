/**
 * 상용(외부) 모델 허용 정책(5단계 M32, PRD 5장·7.6). 판정은 이 파일 한 곳이다 — 세션·서버·CLI 는 여기서 걸러 낸
 * 모델 목록만 본다(화면에서 숨기는 것만으로 막지 않는다).
 *
 * 외부 모델(models[].external)은 다음을 모두 만족할 때만 남는다:
 *   commercial.enabled(사용자 범위에서 켜고, 워크스페이스는 끄기만) · 프로젝트 폴더가 있음 · 신뢰한 폴더 ·
 *   commercial.projects 에 그 폴더(또는 상위 폴더)가 있음.
 * 처음 보낼 때 확인(프로젝트·공급자마다 한 번)은 ExternalConsentStore 에 남긴다 — 사용자 데이터 폴더라 저장소가 고칠 수 없다.
 */
import { mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { SettingsError } from "./load.js";
import type { ModelConnection, Settings } from "./schema.js";

export type CommercialBlock = "disabled" | "no_project" | "untrusted" | "not_allowed";

export interface CommercialContext {
  /** 없으면 프로젝트 밖(외부 모델을 쓰지 않는다) */
  projectRoot?: string;
  trusted: boolean;
  platform?: NodeJS.Platform;
}

export type CommercialAccess = { allowed: true } | { allowed: false; reason: CommercialBlock; message: string };

export interface CommercialPolicyResult {
  settings: Settings;
  /** 걸러 낸 외부 모델 id */
  blocked: string[];
  access: CommercialAccess;
}

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

/** 비교용 경로: 실제 경로(정션·심볼릭 링크를 푼다, 없으면 그대로) → 끝 구분자 제거 → Windows 는 소문자 */
export function normalizeProject(folder: string, platform: NodeJS.Platform = process.platform): string {
  const p = pathApi(platform);
  let resolved = p.resolve(folder);
  if (platform === process.platform) {
    try {
      resolved = realpathSync.native(resolved);
    } catch {
      // 없는 폴더는 적힌 그대로 비교한다
    }
  }
  resolved = resolved.replace(/[\\/]+$/, "");
  return platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** projectRoot 가 허용 목록의 폴더이거나 그 아래인지 */
export function projectAllowed(projects: readonly string[], projectRoot: string, platform: NodeJS.Platform = process.platform): boolean {
  const target = normalizeProject(projectRoot, platform);
  const sep = platform === "win32" ? "\\" : "/";
  return projects.some((folder) => {
    const allowed = normalizeProject(folder, platform);
    return target === allowed || target.startsWith(allowed.endsWith(sep) ? allowed : `${allowed}${sep}`);
  });
}

export function commercialAccess(settings: Settings, ctx: CommercialContext): CommercialAccess {
  const platform = ctx.platform ?? process.platform;
  if (!settings.commercial.enabled) {
    return { allowed: false, reason: "disabled", message: "상용 모델이 꺼져 있습니다(사용자 설정 commercial.enabled, 워크스페이스가 껐을 수도 있습니다)" };
  }
  if (ctx.projectRoot === undefined) return { allowed: false, reason: "no_project", message: "프로젝트 밖에서는 상용 모델을 쓰지 않습니다" };
  if (!ctx.trusted) return { allowed: false, reason: "untrusted", message: "신뢰하지 않은 폴더의 코드는 상용 모델로 보내지 않습니다" };
  if (!projectAllowed(settings.commercial.projects, ctx.projectRoot, platform)) {
    return { allowed: false, reason: "not_allowed", message: `이 프로젝트는 상용 모델 허용 목록에 없습니다(codeagent model allow "${ctx.projectRoot}")` };
  }
  return { allowed: true };
}

/**
 * 허용되지 않으면 외부 모델을 목록에서 뺀다. 기본 모델이 빠지면 남은 첫 모델로.
 * 사내 모델이 하나도 없으면 목록이 빈다 — 모델 선택이 그 이유(blocked)를 알린다.
 */
export function applyCommercialPolicy(settings: Settings, ctx: CommercialContext): CommercialPolicyResult {
  const access = commercialAccess(settings, ctx);
  const blocked = access.allowed ? [] : settings.models.filter((m) => m.external).map((m) => m.id);
  if (blocked.length === 0) return { settings, blocked, access };
  const next = structuredClone(settings);
  next.models = next.models.filter((m) => !m.external);
  const first = next.models[0];
  if (!next.models.some((m) => m.id === next.defaultModel) && first !== undefined) next.defaultModel = first.id;
  return { settings: next, blocked, access };
}

/**
 * 프로젝트가 없는 명령(평가·model check)에서 외부 모델을 고를 때: commercial.enabled 만 본다.
 * 평가 과제는 합성 프로젝트이고 명시적인 명령이라 프로젝트 허용·처음 보낼 때 확인을 받지 않는다(5단계 계획 M32).
 */
export function assertCommercialEnabled(settings: Settings, connection: Pick<ModelConnection, "id" | "external">, where: string): void {
  if (connection.external && !settings.commercial.enabled) {
    throw new SettingsError(where, [`${connection.id}: 외부(상용) 모델인데 상용 모델이 꺼져 있습니다(codeagent model enable — 인터넷이 되는 PC 에서만)`]);
  }
}

/** 허용 목록에 더한 새 목록(이미 있으면 그대로) */
export function withAllowedProject(projects: readonly string[], folder: string, platform: NodeJS.Platform = process.platform): string[] {
  const p = pathApi(platform);
  const resolved = p.resolve(folder);
  const key = normalizeProject(resolved, platform);
  if (projects.some((f) => normalizeProject(f, platform) === key)) return [...projects];
  return [...projects, resolved];
}

/** 허용 목록에서 뺀 새 목록(정확히 그 폴더만 — 상위 폴더 허용은 그대로) */
export function withoutAllowedProject(projects: readonly string[], folder: string, platform: NodeJS.Platform = process.platform): string[] {
  const key = normalizeProject(folder, platform);
  return projects.filter((f) => normalizeProject(f, platform) !== key);
}

export const CONSENT_FILE = "commercial-consent.json";

interface ConsentEntry {
  project: string;
  /** 공급자 주소의 origin(같은 공급자의 다른 모델은 다시 묻지 않는다) */
  provider: string;
  at: string;
}

/** 공급자 이름: baseUrl 의 origin */
export function providerOrigin(connection: Pick<ModelConnection, "baseUrl">): string {
  try {
    return new URL(connection.baseUrl).origin;
  } catch {
    return connection.baseUrl;
  }
}

/** 처음 외부로 보낼 때 받은 확인(프로젝트 × 공급자) */
export class ExternalConsentStore {
  readonly file: string;

  constructor(
    dataDir: string,
    private readonly platform: NodeJS.Platform = process.platform,
  ) {
    this.file = path.join(dataDir, CONSENT_FILE);
  }

  list(): ConsentEntry[] {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as { entries?: unknown };
      if (!Array.isArray(raw.entries)) return [];
      return raw.entries.filter(
        (e): e is ConsentEntry => typeof e === "object" && e !== null && typeof (e as ConsentEntry).project === "string" && typeof (e as ConsentEntry).provider === "string",
      );
    } catch {
      return [];
    }
  }

  has(projectRoot: string, connection: Pick<ModelConnection, "baseUrl">): boolean {
    const project = normalizeProject(projectRoot, this.platform);
    const provider = providerOrigin(connection);
    return this.list().some((e) => e.project === project && e.provider === provider);
  }

  add(projectRoot: string, connection: Pick<ModelConnection, "baseUrl">, now: Date = new Date()): void {
    const project = normalizeProject(projectRoot, this.platform);
    const provider = providerOrigin(connection);
    const entries = this.list().filter((e) => !(e.project === project && e.provider === provider));
    this.save([...entries, { project, provider, at: now.toISOString() }]);
  }

  /** 프로젝트의 확인을 모두 지운다(허용을 거둘 때 — 다시 허용하면 다시 묻는다). 지운 수 */
  removeProject(projectRoot: string): number {
    const project = normalizeProject(projectRoot, this.platform);
    const before = this.list();
    const after = before.filter((e) => e.project !== project);
    if (after.length !== before.length) this.save(after);
    return before.length - after.length;
  }

  private save(entries: ConsentEntry[]): void {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, entries }, null, 2)}\n`);
    renameSync(tmp, this.file);
  }
}
