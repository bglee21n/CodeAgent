import type { ApprovalAnswer, ApprovalRequest, Approver, ModelFailureHandler, PolicyEvent } from "@codeagent/core";
import type { CliIo } from "./io.js";

/** 한 줄을 묻는 쪽(readline/promises 의 Interface 가 이 모양이다) */
export interface LineAsker {
  question(query: string, options: { signal: AbortSignal }): Promise<string>;
}

const GRADE_LABEL: Readonly<Record<string, string>> = {
  write: "파일 수정",
  write_protected: "보호 파일 수정",
  exec: "명령 실행",
  network: "네트워크·원격 반영",
  destructive: "삭제·되돌리기·판정 불가",
};

const MAX_PREVIEW_LINES = 80;

export function formatRequest(request: ApprovalRequest): string[] {
  const lines = [`[승인 요청 ${request.id}] ${request.tool} — ${GRADE_LABEL[request.grade] ?? request.grade}`];
  if (request.reason !== undefined && request.reason !== "") lines.push(`  이유: ${request.reason}`);
  if (request.paths !== undefined && request.paths.length > 0) lines.push(`  파일: ${request.paths.join(", ")}`);
  const command = (request.input as { command?: unknown } | null)?.command;
  if (typeof command === "string") lines.push(`  명령: ${command}`);
  if (request.preview !== undefined) {
    const preview = request.preview.split("\n");
    lines.push(...preview.slice(0, MAX_PREVIEW_LINES).map((l) => `  ${l}`));
    if (preview.length > MAX_PREVIEW_LINES) lines.push(`  … (${preview.length - MAX_PREVIEW_LINES}줄 더)`);
  }
  return lines;
}

/** y·yes·예·ㅇ 이면 승인, 빈 줄·n 이면 거절, 그 밖의 글은 거절 이유로 모델에게 전한다 */
export function parseAnswer(text: string): ApprovalAnswer {
  const t = text.trim();
  if (/^(y|yes|예|네|ㅇ)$/i.test(t)) return { approved: true };
  if (t === "" || /^(n|no|아니오|아니요|ㄴ)$/i.test(t)) return { approved: false };
  return { approved: false, feedback: t };
}

export function createCliApprover(io: CliIo, asker: LineAsker): Approver {
  return async (request, signal) => {
    for (const line of formatRequest(request)) io.out(line);
    try {
      const answer = await asker.question("승인할까요? [y/N, 거절 이유 입력 가능] ", { signal });
      return parseAnswer(answer);
    } catch (error) {
      if (signal.aborted) return { approved: false };
      throw error;
    }
  };
}

/**
 * 모델 서버 장애로 일시 정지했을 때(PRD 7.7) 터미널에서 묻는다. 터미널에서 실행할 때만 — 아니면 작업이 failed 로 끝난다.
 * 작업 상태(대화·체크포인트)는 그대로라 서버를 살린 뒤 y 면 같은 호출부터 이어 간다.
 */
export function createCliModelFailure(io: CliIo, asker: LineAsker): ModelFailureHandler {
  return async (failure, signal) => {
    io.out(`⏸ 모델 서버에 닿지 못해 작업을 멈췄습니다(${failure.code}): ${failure.message}`);
    io.out("  대화와 체크포인트는 그대로입니다. 서버·연결을 확인한 뒤 다시 시도할 수 있습니다.");
    try {
      const answer = await asker.question("다시 시도할까요? [y/N] ", { signal: signal ?? new AbortController().signal });
      return /^(y|yes|예|ㅛ)$/i.test(answer.trim());
    } catch (error) {
      if (signal?.aborted === true) return false;
      throw error;
    }
  };
}

/** 정책 이벤트를 터미널에 그린다 */
export function printPolicyEvent(io: CliIo, event: PolicyEvent): void {
  switch (event.type) {
    case "approval_request":
      return;
    case "approval_resolved":
      if (event.by === "policy") {
        io.out(event.approved ? `  → ${event.id}: 바뀐 정책으로 승인 없이 진행합니다` : `  → ${event.id}: 바뀐 정책으로 거부했습니다`);
      }
      else if (event.by === "cancel") io.out(`  → ${event.id}: 취소했습니다`);
      else io.out(`  → ${event.id}: ${event.approved ? "승인" : "거절"}${event.feedback === undefined ? "" : ` (${event.feedback})`}`);
      return;
    case "mode_changed":
      io.out(`모드: ${event.mode === "auto" ? "자동" : "승인"}`);
      return;
    case "read_only_changed":
      io.out(event.readOnly ? "읽기 전용으로 바뀌었습니다" : "읽기 전용이 풀렸습니다");
      return;
    case "notice":
      io.out(`알림: ${event.message}`);
      return;
  }
}
