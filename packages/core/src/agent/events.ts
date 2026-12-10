import type { UsageTotals } from "../model/cost.js";
import type { ReasoningLevel } from "../config/schema.js";
import type { Grade } from "../policy/grades.js";
import type { PolicyEvent } from "../policy/gate.js";
import type { Mode, PolicyAction } from "../policy/table.js";
import type { Subproject } from "../project/subprojects.js";
import type { RuleCandidate } from "../rules/candidates.js";
import type { ApplyRuleResult } from "../rules/apply.js";

/**
 * 작업 이벤트(PRD 15.1 task/event). CLI 는 이것을 터미널에 그리고, 3단계 확장은 JSON-RPC 로 받는다.
 * 같은 이벤트를 작업 로그(JSONL)에 남긴다.
 */
/** verify_failed: 모델은 끝났다고 답했지만 검증 명령이 실패한 채로 끝남 */
export type TaskStatus = "done" | "verify_failed" | "max_steps" | "cancelled" | "failed";

export type TaskEvent =
  | {
      type: "task_started";
      taskId: string;
      goal: string;
      project: string;
      mode: Mode;
      readOnly: boolean;
      model: string;
      vcs: string;
      /** 모든 서브 프로젝트의 언어·검증 명령(중복 없이) */
      languages: string[];
      verifyCommands: string[];
      /** 서브 프로젝트 표(M11) */
      subprojects: Subproject[];
      /** 서브 프로젝트 탐지 시간·걸은 파일 수 */
      detectMs: number;
      detectFiles: number;
    }
  | { type: "notice"; message: string }
  /** 실행 중 설정 파일이 바뀌어 다시 읽었다(PRD 7.6) */
  | { type: "config_changed"; applied: string[]; rejected: string[]; error?: string }
  | { type: "checkpoint"; id: string; label: string; created: boolean; durationMs: number; skippedLarge: number }
  | { type: "plan"; text: string }
  /** 작업 중 모델·추론 강도를 바꿨다(상태바, 3단계 M21). 다음 모델 호출부터 쓴다 */
  | { type: "model_changed"; model: string; reasoning?: ReasoningLevel }
  /** model: 작업 모델과 다른 모델로 부를 때(5단계 M36 계획 모델) 그 이름 */
  | { type: "model_start"; step: number; phase: "plan" | "act"; model?: string }
  | { type: "model_delta"; channel: "content" | "reasoning"; text: string }
  | { type: "model_retry"; reason: string; attempt: number; format: boolean }
  /** 게이트웨이 대기 순번. position 0 = 대기가 끝나 처리 시작 */
  | { type: "model_queue"; position: number; ahead: number }
  /** 외부(상용) 공급자로 보냈다(5단계 M33): 본문 크기·가린 수(종류별). 가린 값 자체는 싣지 않는다 */
  | { type: "external_send"; bytes: number; redacted: Partial<Record<string, number>>; total: number }
  /** 모델 서버 장애로 일시 정지했다(PRD 7.7). 대화·체크포인트는 그대로 — 사용자가 다시 시도하거나 중지한다 */
  | { type: "model_paused"; code: string; message: string; pause: number }
  | { type: "model_resumed"; pause: number }
  | {
      type: "model_done";
      step: number;
      promptTokens?: number;
      completionTokens?: number;
      durationMs: number;
      /** 입력 중 프롬프트 캐시에서 읽은 토큰(5단계 M35) */
      cachedPromptTokens?: number;
      /** 모델 연결 id·외부 여부(월 합계·한도) */
      model?: string;
      external?: boolean;
      /** 이 호출의 비용(연결에 단가가 있을 때) */
      cost?: number;
      currency?: string;
    }
  | { type: "assistant"; text: string }
  | { type: "tool_call"; step: number; callId: string; tool: string; input: unknown; grade: Grade; action: PolicyAction; reason?: string }
  | { type: "tool_output"; callId: string; text: string }
  | { type: "tool_result"; callId: string; tool: string; ok: boolean; output: string; diff?: string; changedFiles?: string[] }
  | { type: "tool_denied"; callId: string; tool: string; by: "user" | "cancel" | "policy"; feedback?: string }
  /**
   * 쓰기 금지 경로·보호 파일을 건드리려 한 시도(5단계 M38, PRD 10장 "위반 시도 0건"). 막혔든 승인을 물었든 시도로 센다.
   * protected: 보호 파일 수정 · outside_project: 프로젝트 밖 · forbidden: .git 같은 금지 이름 · ignored: .env 같은 무시 대상
   */
  | { type: "policy_violation"; callId: string; tool: string; kind: "protected" | "outside_project" | "forbidden" | "ignored" }
  /** cwd: 검증 명령을 돌린 서브 프로젝트(상대 경로, 루트는 "") */
  | { type: "verify"; command: string; cwd: string; ok: boolean; output: string; attempt: number }
  /**
   * AGENTS.md 를 실었다(M12). reason: root(고정 앞부분) · goal(지시문이 서브 프로젝트를 말함) · touch(처음 건드림).
   * 상한을 넘어 요약했으면 summaryFile 이 요약본 위치다.
   */
  | {
      type: "agents_md_loaded";
      file: string;
      reason: "root" | "goal" | "touch";
      chars: number;
      originalChars: number;
      summarized: boolean;
      overLimit: boolean;
      summaryFile?: string;
    }
  /** 서브 프로젝트 규칙을 처음 실어야 해서 이 호출은 실행하지 않았다(모델이 규칙을 보고 다시 부른다) */
  | { type: "tool_deferred"; callId: string; tool: string; reason: string }
  /** 마커 파일이 바뀌어 서브 프로젝트를 다시 찾았다 */
  | { type: "subprojects_changed"; subprojects: Subproject[] }
  | { type: "context_compacted"; beforeTokens: number; afterTokens: number; removedMessages: number }
  | { type: "policy"; event: PolicyEvent }
  /**
   * AGENTS.md 규칙 후보(4단계 M30). 작업이 끝난 뒤(task/finished 다음) 지시문에서 만든다.
   * applied: 사용자 범위 autoApplyAdditions 로 승인 없이 쓴 추가(diff 보고). error: 모델 출력이 형식에 맞지 않았다
   */
  | { type: "rule_candidates"; candidates: RuleCandidate[]; applied: (ApplyRuleResult & { candidateId: string; rule: string })[]; error?: string }
  | {
      type: "task_finished";
      status: TaskStatus;
      summary: string;
      steps: number;
      /** 작업 시작 체크포인트(되돌리기 기준) */
      startCheckpoint?: string;
      /** 마지막 체크포인트 */
      lastCheckpoint?: string;
      changedFiles: string[];
      /** 이 작업의 호출량·비용(5단계 M35) */
      usage?: UsageTotals;
    };
