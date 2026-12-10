/**
 * 설정 화면의 키 이름·설명(UI 설정 1단계). 화면은 이것을 그리기만 한다 — 키 목록·규칙은 스키마와 narrow.ts.
 * 설명에는 워크스페이스에서 바꿀 수 있는 방향(좁히기·더하기·빼기)을 적는다.
 */

export interface SettingDoc {
  label: string;
  description: string;
}

const DOCS: Record<string, SettingDoc> = {
  defaultModel: { label: "기본 모델", description: "새 작업에 쓰는 모델 연결. 워크스페이스는 사용자 설정에 있는 모델 중에서만 고릅니다." },
  allowedModels: { label: "이 폴더에서 쓸 모델", description: "워크스페이스 전용. 사용자 설정의 모델 목록에서 빼기만 합니다(더할 수 없음)." },
  models: { label: "모델 연결", description: "모델 서버 주소·모델 이름·프로필·토큰 이름 목록. 토큰 값은 여기에 쓰지 않고 로그인으로 저장합니다." },
  "routing.plan": { label: "계획 모델", description: "계획 단계에만 쓸 모델 연결. 비우면 작업 모델로 계획합니다." },
  "timeouts.connectMs": { label: "연결 제한 시간(ms)", description: "모델 서버에 연결하는 최대 시간. 워크스페이스는 줄이기만 합니다." },
  "timeouts.idleMs": { label: "응답 멈춤 제한(ms)", description: "응답이 이 시간 동안 오지 않으면 끊고 다시 시도합니다." },
  "timeouts.queueMs": { label: "대기열 제한(ms)", description: "게이트웨이 대기열에서 기다리는 최대 시간." },
  "timeouts.firstTokenMs": { label: "첫 토큰 제한(ms)", description: "요청 뒤 첫 글자가 올 때까지의 최대 시간." },
  "timeouts.totalMs": { label: "모델 호출 전체 제한(ms)", description: "모델 호출 하나의 최대 시간." },
  "retry.attempts": { label: "다시 시도 횟수", description: "모델 서버의 일시 오류(연결 끊김·503 등) 때 다시 보내는 횟수. 워크스페이스는 줄이기만 합니다." },
  "retry.baseDelayMs": { label: "다시 시도 첫 대기(ms)", description: "첫 재시도 전 대기. 이후 두 배씩 늘어납니다." },
  "retry.maxDelayMs": { label: "다시 시도 최대 대기(ms)", description: "재시도 대기의 상한." },
  "files.ignore": { label: "무시할 파일", description: ".agentignore 와 같은 형식. 읽기·검색·수정에서 뺍니다. 워크스페이스는 더하기만 합니다." },
  "files.searchExclude": { label: "검색에서 뺄 경로", description: "검색·목록에서만 뺍니다(읽기는 됩니다). 워크스페이스는 더하기만 합니다." },
  "files.forbiddenNames": { label: "다룰 수 없는 파일 이름", description: "이 이름의 파일은 읽지도 고치지도 않습니다. 워크스페이스는 더하기만 합니다." },
  "files.forbiddenPaths": { label: "다룰 수 없는 경로", description: "프로젝트 기준 경로(/ 로 시작). 워크스페이스는 더하기만 합니다." },
  "files.maxReadLines": { label: "한 번에 읽는 최대 줄 수", description: "read_file 과 붙인 맥락의 파일당 줄 수. 워크스페이스는 줄이기만 합니다." },
  "files.maxFileBytes": { label: "다룰 파일 최대 크기(바이트)", description: "이보다 큰 파일은 읽거나 고치지 않습니다." },
  "files.maxSearchResults": { label: "검색 결과 최대 개수", description: "search 도구가 돌려주는 최대 줄 수." },
  "files.newFileEncoding": { label: "새 파일 인코딩", description: "새로 만드는 파일의 인코딩. 기존 파일은 원래 인코딩을 지킵니다." },
  "files.newFileEol": { label: "새 파일 줄 끝", description: "새로 만드는 파일의 줄 끝(lf·crlf). 기존 파일은 원래 줄 끝을 지킵니다." },
  "shell.executable": { label: "셸 실행 파일", description: "명령을 돌리는 PowerShell 경로. 사용자 범위에만." },
  "shell.defaultTimeoutMs": { label: "명령 기본 제한 시간(ms)", description: "모델이 시간을 정하지 않은 명령의 제한. 워크스페이스는 줄이기만 합니다." },
  "shell.maxTimeoutMs": { label: "명령 최대 제한 시간(ms)", description: "모델이 정할 수 있는 시간의 상한." },
  "shell.maxOutputBytes": { label: "명령 출력 최대(바이트)", description: "넘으면 앞뒤만 남기고 모델에 보냅니다." },
  "shell.envAllow": { label: "명령에 넘길 환경변수", description: "여기 있는 환경변수만 명령에 넘깁니다. 워크스페이스는 빼기만 합니다." },
  "shell.envSet": { label: "명령에 더할 환경변수", description: "비밀값이 아닌 값만. 사용자 범위에만." },
  "policy.defaultMode": { label: "기본 모드", description: "approve: 파일 수정·명령마다 승인. auto: 일반 파일 수정은 진행 뒤 보고. 워크스페이스는 자동 모드를 켤 수 없습니다." },
  "policy.allowAuto": { label: "자동 모드 허용", description: "끄면 자동 모드를 고를 수 없습니다. 워크스페이스는 끄기만 합니다." },
  "policy.protectedFiles": { label: "보호 파일", description: "자동 모드에서도 수정마다 승인을 받는 파일(glob). 워크스페이스는 더하기만 합니다." },
  "policy.allowedCommands": { label: "승인 없이 돌릴 명령", description: "승인 모드에서도 묻지 않고 돌리는 명령(앞부분 일치). 워크스페이스는 빼기만 합니다." },
  "checkpoint.enabled": { label: "체크포인트", description: "작업 전 상태를 그림자 Git 에 남겨 되돌릴 수 있게 합니다." },
  "checkpoint.maxFileBytes": { label: "체크포인트 파일 최대 크기(바이트)", description: "이보다 큰 파일은 체크포인트에 넣지 않습니다." },
  "vcs.lockRetries": { label: "잠금 다시 시도 횟수", description: "Git·SVN 잠금(index.lock 등)이 있을 때 다시 해 보는 횟수." },
  "vcs.lockRetryDelayMs": { label: "잠금 다시 시도 간격(ms)", description: "잠금 재시도 사이의 대기." },
  "vcs.svnServerQueries": { label: "SVN 서버 조회", description: "svn status -u 같은 서버 질의를 할지. 워크스페이스는 끄기만 합니다." },
  "commercial.enabled": { label: "외부(상용) 모델 허용", description: "외부 모델로 코드를 보내는 것을 허용합니다. 워크스페이스는 끄기만 합니다." },
  "commercial.projects": { label: "외부 모델을 쓸 프로젝트", description: "외부 모델을 허용할 프로젝트 폴더 경로. 사용자 범위에만 — 저장소가 스스로를 허용하지 못합니다." },
  "commercial.monthlyLimit": { label: "월 사용 한도", description: '외부 모델 비용의 달 한도. 예: {"currency":"USD","amount":50}. 닿으면 새 호출을 막습니다.' },
  "agentsMd.keepHeadings": { label: "원문 그대로 둘 절", description: "AGENTS.md 가 길 때도 요약하지 않는 제목. 워크스페이스는 더하기만 합니다." },
  "agentsMd.ruleTriggers": { label: "규칙 후보 거르기 표현", description: "지시에 이 표현이 있으면 작업 뒤 AGENTS.md 규칙 후보를 만듭니다. 사용자 범위에만." },
  "agentsMd.autoApplyAdditions": { label: "규칙 추가 자동 반영", description: "규칙 후보 중 추가는 묻지 않고 AGENTS.md 에 씁니다(되돌리기 가능). 사용자 범위에만." },
  "tools.registered": { label: "등록 도구", description: "사내 명령·HTTP 를 도구로 등록합니다(이름·설명·인자·등급). 사용자 범위에만." },
  "tools.disabled": { label: "끌 도구", description: "모델에 내놓지 않을 도구 이름. 워크스페이스는 더하기만 합니다." },
  "mcp.servers": { label: "MCP 서버", description: "실행 명령·인자·도구 등급·비밀 환경변수 이름. 사용자 범위에만." },
  "mcp.disabled": { label: "끌 MCP 서버·도구", description: "서버 ID 또는 서버ID/도구 이름. 워크스페이스는 더하기만 합니다." },
  "lsp.diagnosticsAfterEdit": { label: "편집 뒤 진단", description: "파일을 고친 뒤 편집기 언어 기능이 낸 새 오류를 모델에 알립니다." },
  "lsp.waitMs": { label: "진단 대기(ms)", description: "편집 뒤 언어 서버의 진단을 기다리는 시간." },
  "lsp.maxItems": { label: "진단 최대 개수", description: "한 번에 모델에 보내는 진단 수." },
};

const PREFIX: Array<[RegExp, (name: string) => SettingDoc]> = [
  [/^profiles\.(.+)$/, (n) => ({ label: `모델 프로필 ${n}`, description: "컨텍스트 예산·최대 단계·추론 강도·요청 파라미터. 사용자 범위에만(파일을 직접 고칩니다)." })],
  [/^languages\.(.+)$/, (n) => ({ label: `언어 프로필 ${n}`, description: "감지 파일·검증 명령·린트. 워크스페이스는 검증 명령을 바꿀 수 있습니다(파일을 직접 고칩니다)." })],
];

export function settingDoc(key: string): SettingDoc | undefined {
  const known = DOCS[key];
  if (known !== undefined) return known;
  for (const [re, make] of PREFIX) {
    const m = re.exec(key);
    if (m?.[1] !== undefined) return make(m[1]);
  }
  return undefined;
}
