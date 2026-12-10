/**
 * 지난 작업(3단계 계획 M19): 작업 로그(JSONL, 사용자 데이터 폴더)를 읽어 목록·이벤트를 돌려준다. 새 저장소를 만들지 않는다.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import type { TaskEvent, TaskStatus } from "./events.js";

export interface TaskSummary {
  taskId: string;
  goal: string;
  /** ISO 시각 */
  startedAt: string;
  status?: TaskStatus;
  summary?: string;
  changedFiles: string[];
}

const TASK_ID = /^[0-9]{8}-[0-9]{6}-[a-z0-9]{1,8}$/;

function records(file: string): Array<{ time?: string; event?: TaskEvent }> {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.trim() !== "")
    .flatMap((l) => {
      try {
        return [JSON.parse(l) as { time?: string; event?: TaskEvent }];
      } catch {
        return [];
      }
    });
}

/** 최근 작업부터 */
export function listTasks(logsDir: string, limit = 30): TaskSummary[] {
  if (!existsSync(logsDir)) return [];
  const ids = readdirSync(logsDir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => f.slice(0, -".jsonl".length))
    .filter((id) => TASK_ID.test(id))
    .sort()
    .reverse()
    .slice(0, limit);
  return ids.flatMap((taskId) => {
    const rs = records(path.join(logsDir, `${taskId}.jsonl`));
    const started = rs.find((r) => r.event?.type === "task_started");
    if (started?.event?.type !== "task_started") return [];
    const finished = rs.findLast((r) => r.event?.type === "task_finished")?.event;
    return [
      {
        taskId,
        goal: started.event.goal,
        startedAt: started.time ?? "",
        changedFiles: finished?.type === "task_finished" ? finished.changedFiles : [],
        ...(finished?.type === "task_finished" ? { status: finished.status, summary: finished.summary } : {}),
      },
    ];
  });
}

/** 작업 로그 하나를 지운다(화면의 기록 지우기 — UI 2단계). 체크포인트는 그대로 둔다. 없으면 false */
export function deleteTask(logsDir: string, taskId: string): boolean {
  if (!TASK_ID.test(taskId)) return false;
  const file = path.join(logsDir, `${taskId}.jsonl`);
  if (!existsSync(file)) return false;
  rmSync(file);
  return true;
}

/** 작업 하나의 이벤트(로그에 남긴 것 — 모델 출력 조각·셸 출력 조각은 없다). 없는 작업이면 undefined */
export function readTask(logsDir: string, taskId: string): TaskEvent[] | undefined {
  if (!TASK_ID.test(taskId)) return undefined;
  const file = path.join(logsDir, `${taskId}.jsonl`);
  if (!existsSync(file)) return undefined;
  return records(file).flatMap((r) => (r.event === undefined ? [] : [r.event]));
}
