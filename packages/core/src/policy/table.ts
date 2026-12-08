import type { Grade } from "./grades.js";

/** 모드(PRD 7.4): 승인 모드 / 자동 모드 */
export const MODES = ["approve", "auto"] as const;
export type Mode = (typeof MODES)[number];

/** 동작(PRD 15.3): 그냥 실행 / 실행 후 보고 / 승인 후 실행 */
export type PolicyAction = "auto" | "report" | "ask";

/**
 * 등급 × 모드 → 동작. PRD 15.3 표를 그대로 옮긴 데이터다. 정책은 여기서만 정한다.
 * network·destructive·write_protected·exec 는 두 모드 모두 승인이다.
 */
export const POLICY_TABLE: Readonly<Record<Grade, Readonly<Record<Mode, PolicyAction>>>> = {
  read: { approve: "auto", auto: "auto" },
  write: { approve: "ask", auto: "report" },
  write_protected: { approve: "ask", auto: "ask" },
  verify: { approve: "auto", auto: "auto" },
  exec: { approve: "ask", auto: "ask" },
  network: { approve: "ask", auto: "ask" },
  destructive: { approve: "ask", auto: "ask" },
};

export function actionFor(grade: Grade, mode: Mode): PolicyAction {
  return POLICY_TABLE[grade][mode];
}

/** 자동 모드를 켤 때 한 번 알리는 남는 위험(PRD 7.4·13장) */
export const AUTO_MODE_NOTICE =
  "자동 모드에서는 일반 파일 수정을 묻지 않고 진행한 뒤 diff 로 보고합니다. " +
  "검증 명령(테스트·빌드·린트)은 두 모드 모두 자동으로 실행되므로, 에이전트가 고친 테스트 코드가 사람의 확인 없이 실행됩니다. " +
  "빌드·테스트 설정 파일(보호 파일) 수정, 그 밖의 명령, 삭제·원격 반영은 계속 승인을 받습니다.";
