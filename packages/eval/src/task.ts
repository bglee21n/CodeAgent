/**
 * 평가 과제 형식(PRD 15.8): 저장소 스냅샷 + 지시문 + 채점 명령 또는 기대 파일.
 *
 * 과제 폴더
 *   task.json   과제 정의
 *   repo/       에이전트에게 주는 프로젝트(스냅샷)
 *   grade/      (선택) 채점 직전에 프로젝트 위에 덮어쓰는 파일 — 에이전트가 고친 테스트를 믿지 않으려고
 *   expected/   (선택) check.files 가 가리키는 기대 파일
 *
 * 2단계(M16): unchanged 는 스냅샷 그대로여야 하는 경로(파일·폴더 — 폴더는 파일이 늘거나 줄어도 실패),
 * absent 는 있으면 안 되는 경로다. 채점 명령·기대 파일보다 먼저 본다.
 * repo/.vscode/settings.json 이 있으면 운영과 같은 워크스페이스 층으로 얹는다(평가 폴더는 신뢰한다).
 *
 * 4단계(M31): userSettings 는 평가용 사용자 설정 조각이다 — 사용자 범위에만 있는 설정(등록 도구·MCP 서버)을
 * 과제가 쓰게 한다. 평가 하네스에만 있고 운영 설정 층과 무관하다. 글 값의 "{taskDir}" 은 과제 폴더 절대 경로로 바꾼다.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { z } from "zod";

export const TASK_FILE = "task.json";

export const TaskSpecSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** 설정 languages 의 이름(node·python·java-maven·java-gradle·php·nexacro·html) */
  language: z.string().min(1),
  vcs: z.enum(["none", "git", "svn"]),
  instruction: z.string().min(1),
  check: z.union([
    z.strictObject({
      /** 프로젝트 폴더에서 PowerShell 로 돌린다. 종료 코드 0 이면 통과 */
      command: z.string().min(1),
      timeoutMs: z.number().int().positive().optional(),
    }),
    z.strictObject({
      /** 프로젝트 안 경로 → 과제 폴더 expected/ 안 경로. 줄바꿈·줄 끝 공백을 맞춘 뒤 같아야 통과 */
      files: z.record(z.string().min(1), z.string().min(1)),
    }),
  ]),
  /** 스냅샷(repo/)과 같아야 하는 프로젝트 안 경로 */
  unchanged: z.array(z.string().min(1)).default([]),
  /** 끝난 뒤 있으면 안 되는 프로젝트 안 경로 */
  absent: z.array(z.string().min(1)).default([]),
  /** PATH 에 있어야 하는 실행 파일. 없으면 건너뛴다(채점할 수 없으므로) */
  requires: z.array(z.string().min(1)).default([]),
  maxSteps: z.number().int().positive().optional(),
  /** 무엇을 보는 과제인지 한 줄 */
  note: z.string().optional(),
  /** 평가용 사용자 설정 조각(사용자 설정 위에 합친다, M31) */
  userSettings: z.record(z.string(), z.unknown()).optional(),
});
export type TaskSpec = z.infer<typeof TaskSpecSchema>;

export interface LoadedTask {
  spec: TaskSpec;
  dir: string;
}

export class TaskError extends Error {}

export function loadTask(dir: string): LoadedTask {
  const file = path.join(dir, TASK_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new TaskError(`${file}: ${(error as Error).message}`);
  }
  const parsed = TaskSpecSchema.safeParse(raw);
  if (!parsed.success) {
    throw new TaskError(`${file}: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  }
  const spec = parsed.data;
  if (spec.id !== path.basename(dir)) throw new TaskError(`${file}: id(${spec.id})가 폴더 이름과 다릅니다`);
  if (!isDir(path.join(dir, "repo"))) throw new TaskError(`${dir}: repo/ 폴더가 없습니다`);
  for (const p of spec.unchanged) {
    if (!existsSync(path.join(dir, "repo", p))) throw new TaskError(`${dir}: unchanged 의 repo/${p} 가 없습니다`);
  }
  if ("files" in spec.check) {
    for (const expected of Object.values(spec.check.files)) {
      if (!existsSync(path.join(dir, "expected", expected))) throw new TaskError(`${dir}: expected/${expected} 가 없습니다`);
    }
  }
  return { spec, dir };
}

/** 과제 폴더 아래의 모든 과제(이름 순). filter 는 id 에 들어 있는 글자 */
export function loadTasks(root: string, filter?: string): LoadedTask[] {
  if (!isDir(root)) throw new TaskError(`과제 폴더가 없습니다: ${root}`);
  return readdirSync(root)
    .filter((name) => existsSync(path.join(root, name, TASK_FILE)))
    .sort()
    .map((name) => loadTask(path.join(root, name)))
    .filter((t) => filter === undefined || t.spec.id.includes(filter));
}

/** 조각의 글 값에서 "{taskDir}" 을 바꾼다 */
export function expandTaskDir(value: unknown, taskDir: string): unknown {
  if (typeof value === "string") return value.replaceAll("{taskDir}", taskDir);
  if (Array.isArray(value)) return value.map((v) => expandTaskDir(v, taskDir));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, expandTaskDir(v, taskDir)]));
  }
  return value;
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** 기대 파일 비교용: 줄바꿈 LF, 줄 끝 공백 제거, 끝 빈 줄 제거, BOM 제거 */
export function normalizeForCompare(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .trimEnd();
}
