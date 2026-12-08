/**
 * 에이전트가 파일을 두는 위치의 규칙(PRD 7.2·9장, 15.4).
 *
 * - 설정: 사용자 범위 설정 파일 하나. Windows 는 로밍 프로필(%APPDATA%)에 둔다.
 * - 데이터: 프로젝트별 체크포인트(그림자 Git)와 로그. 프로젝트 폴더 밖(%LOCALAPPDATA%)에 둔다.
 *   프로젝트 폴더에는 아무것도 만들지 않는다.
 * - CODEAGENT_HOME 을 주면 둘 다 그 아래로 옮긴다(테스트·휴대용 실행용).
 */
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import path from "node:path";

export const APP_DIR_NAME = "CodeAgent";
export const HOME_ENV = "CODEAGENT_HOME";

export interface PathEnv {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  homedir: string;
}

export interface AgentDirs {
  /** 사용자 범위 설정이 있는 폴더 */
  configDir: string;
  /** 프로젝트별 데이터(체크포인트·로그)가 있는 폴더 */
  dataDir: string;
}

export interface ProjectDirs {
  id: string;
  root: string;
  checkpoints: string;
  logs: string;
}

export function currentPathEnv(): PathEnv {
  return { platform: process.platform, env: process.env, homedir: homedir() };
}

function pathFor(platform: NodeJS.Platform): path.PlatformPath {
  return platform === "win32" ? path.win32 : path.posix;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.trim() !== "" ? value : undefined;
}

export function agentDirs(input: PathEnv = currentPathEnv()): AgentDirs {
  const p = pathFor(input.platform);
  const override = nonEmpty(input.env[HOME_ENV]);
  if (override !== undefined) {
    const home = p.resolve(override);
    return { configDir: p.join(home, "config"), dataDir: p.join(home, "data") };
  }
  if (input.platform === "win32") {
    const roaming = nonEmpty(input.env["APPDATA"]) ?? p.join(input.homedir, "AppData", "Roaming");
    const local = nonEmpty(input.env["LOCALAPPDATA"]) ?? p.join(input.homedir, "AppData", "Local");
    return { configDir: p.join(roaming, APP_DIR_NAME), dataDir: p.join(local, APP_DIR_NAME) };
  }
  const config = nonEmpty(input.env["XDG_CONFIG_HOME"]) ?? p.join(input.homedir, ".config");
  const data = nonEmpty(input.env["XDG_DATA_HOME"]) ?? p.join(input.homedir, ".local", "share");
  const name = APP_DIR_NAME.toLowerCase();
  return { configDir: p.join(config, name), dataDir: p.join(data, name) };
}

export function settingsFile(dirs: AgentDirs, platform: NodeJS.Platform = process.platform): string {
  return pathFor(platform).join(dirs.configDir, "settings.json");
}

/**
 * 프로젝트 루트의 식별자. 호출자는 심볼릭 링크·정션을 해석한 실제 경로를 넘긴다(경로 해석은 M2 의 fs 모듈).
 * Windows 는 경로의 대소문자를 구분하지 않으므로 소문자로 맞춘 뒤 해시한다.
 */
export function projectId(projectRoot: string, platform: NodeJS.Platform = process.platform): string {
  const p = pathFor(platform);
  let normalized = p.resolve(projectRoot);
  if (normalized.length > p.parse(normalized).root.length) {
    normalized = normalized.replace(/[\\/]+$/, "");
  }
  if (platform === "win32") normalized = normalized.toLowerCase();
  return createHash("sha256").update(normalized, "utf8").digest("hex").slice(0, 16);
}

export function projectDirs(
  dirs: AgentDirs,
  projectRoot: string,
  platform: NodeJS.Platform = process.platform,
): ProjectDirs {
  const p = pathFor(platform);
  const id = projectId(projectRoot, platform);
  const root = p.join(dirs.dataDir, "projects", id);
  return { id, root, checkpoints: p.join(root, "checkpoints"), logs: p.join(root, "logs") };
}
