/** 정책 등급(PRD 15.3). 도구와 명령은 실행 전에 이 중 하나로 분류된다. */
export const GRADES = ["read", "write", "write_protected", "verify", "exec", "network", "destructive"] as const;
export type Grade = (typeof GRADES)[number];

export interface Classification {
  grade: Grade;
  /** 영향을 받는 파일(프로젝트 기준 상대 경로). 정책 엔진이 보호 파일 여부를 다시 본다. */
  paths?: string[];
  /** 사용자에게 보여 줄 판정 이유 */
  reason?: string;
  /** 등급과 무관하게 늘 승인을 받는다(등록 도구의 approval: always, 4단계 M25). 승인을 더하기만 한다 */
  alwaysAsk?: boolean;
}
