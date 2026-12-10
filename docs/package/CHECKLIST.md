# 반입 후 점검 목록

사내 PC에서 처음 실행할 때 위에서부터 따라 하고, 각 항목의 결과 칸을 채워 개발 담당에게 돌려준다.
막히는 항목이 있어도 다음 항목은 계속 본다. 이 파일을 복사해 쓰면 된다.

- 점검일:
- 점검자:
- PC(OS 버전):
- 패키지 버전·커밋(`.\agent.cmd verify-install` 첫 줄):

## 0. 패키지

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 0-1 | 파일 손상·누락 | `.\agent.cmd verify-install` | `이상 없음` | |
| 0-2 | 백신·반입 규정 | `node.exe`·`mingit\` 실행 파일이 격리·삭제되지 않았는지, 반입 승인 번호 | 격리 없음 | |
| 0-3 | 인터넷 없이 실행 | 인터넷이 막힌 PC에서 `.\agent.cmd --version` | 버전 출력 | |
| 0-4 | 경로 | `.\agent.cmd paths --project <프로젝트>` | 설정·데이터 위치 출력 | |
| 0-5 | VS Code 확장 설치 | `.\install.cmd` (VS Code 를 못 찾으면 `--code <VS Code 설치 폴더>`) → 창 다시 불러오기 | `설치했습니다` 또는 `이미 설치되어 있습니다`, 활동 표시줄에 CodeAgent 아이콘 | |

## 1. 모델 서버 접속

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 1-1 | 접속·스트리밍 | `settings.json` 의 `baseUrl` 을 모델 서버로 바꾸고 `.\agent.cmd model check --mode native` | 연결 성공, 응답이 조각으로 도착 | |
| 1-2 | 인터넷 PC에서도 접속 | 망분리의 인터넷 PC에서 1-1 반복 | 연결 성공 | |
| 1-3 | 응답 시간 | 1-1 출력의 첫 토큰·전체 시간 | 기록만 | |

## 2. 도구 호출 파싱

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 2-1 | 네이티브 도구 호출 | `.\agent.cmd model check --mode both` | native 성공(실패면 vLLM `--tool-call-parser` 확인) | |
| 2-2 | JSON 텍스트 대체 | 2-1 의 json_text 결과 | 성공 | |
| 2-3 | 프로필 결정 | 2-1 이 실패하면 프로필 `toolCallMode` 를 `json_text` 로 | 결정 기록 | |

## 3. 명령 실행 코드(Job Object 도우미)

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 3-1 | 도우미 컴파일 | 작은 프로젝트에서 `.\agent.cmd run "dir 결과를 알려줘" --project <폴더> --mode auto` 뒤 `%LOCALAPPDATA%\CodeAgent\bin\codeagent-job-*.dll` 이 생겼는지 | DLL 있음 | |
| 3-2 | 차단 여부 | 3-1 출력에 PowerShell `Add-Type` 오류·AppLocker·WDAC·백신 경고가 없는지 | 없음(있으면 문구 그대로 적기) | |

막히면: 도우미 없이 `taskkill /T /F` 와 자손 목록으로 끝내므로 동작은 하지만, 중간 프로세스가 먼저 끝난 손자 프로세스가 남을 수 있다.

## 4. 형상 관리(SVN·Git)

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 4-1 | svn 실행 파일 | svn-scm 이 동작하는 PC에서 `.\agent.cmd run "형상 관리 상태를 알려줘" --project <SVN 작업 사본>` | `vcs_status` 결과에 변경 목록 | |
| 4-2 | 서버 조회 | 같은 작업 사본에서 "최근 로그 5개를 보여줘" | `vcs_log` 결과(사내 SVN 서버 호출) | |
| 4-3 | svn-scm 과 동시 사용 | VS Code 에서 같은 작업 사본을 열어 둔 채 4-1·4-2 반복 | 잠금 오류(E155004) 없이 끝나거나 재시도 뒤 성공 | |
| 4-4 | 커밋은 승인 | 승인 모드에서 "바뀐 파일을 커밋해줘" → 승인 요청이 뜨면 **거절** | 승인 요청이 `network` 등급으로 뜬다 | |
| 4-5 | Git 프로젝트 | Git 프로젝트에서 4-1 반복(시스템 Git 없는 PC면 동봉 MinGit) | 상태 출력 | |

## 5. 사내 파일 인코딩

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 5-1 | cp949 + CRLF 파일 수정 | 사내 프로젝트 사본에서 cp949·CRLF 파일의 한 줄을 고치게 한다 | `svn diff`(또는 `git diff`)에 바꾼 줄만 나온다 | |
| 5-2 | 한글 깨짐 | 5-1 파일을 편집기로 열어 한글 확인 | 깨짐 없음 | |
| 5-3 | 되돌리기 | `.\agent.cmd checkpoint restore <작업 시작 id> --project <사본>` | 원래 내용과 같음 | |

## 6. 평가 과제(모델 서버)

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 6-1 | 전체 실행 | `.\agent.cmd eval` | 보고서 `.md` 경로 출력 | |
| 6-2 | 기준선 비교 | 6-1 보고서와 개발 PC 기준선(저장소 `eval/baselines/`)의 성공률·시간·단계 수 비교 | 기록 | |
| 6-3 | 건너뛴 과제 | 6-1 의 "건너뜀" 이유(없는 도구) | 기록 — Maven·Gradle·PHP 가 있는 PC에서 다시 | |
| 6-4 | 승인 요청 | 6-1 보고서의 "승인 요청" 절 | 보호 파일·네트워크 요청 목록 기록 | |

## 7. 2단계 기능

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 7-1 | 게이트웨이 로그인 | 연결에 `"secret"` 을 넣고 `.\agent.cmd login` 에 받은 토큰 입력 | `저장했습니다: … (Windows DPAPI…)`, 이어서 `사용자 <이름>` 출력 | |
| 7-2 | 토큰이 파일에 없음 | `%LOCALAPPDATA%\CodeAgent` 와 `%APPDATA%\CodeAgent` 에서 토큰 앞 10자를 검색(`findstr /s /m`) | 찾지 못함 | |
| 7-3 | 게이트웨이 확인 | `.\agent.cmd model check --mode native` | `게이트웨이: 인증 통과`·`사용량 반영 확인` | |
| 7-4 | 대기 순번 | 다른 사람이 작업하는 동안(또는 게이트웨이 `concurrency: 1` 로) `.\agent.cmd run …` | `대기 중 — 순번 N` → `차례가 와서 처리 시작` | |
| 7-5 | 순번 조회 | `.\agent.cmd queue` | 처리 중·대기 건수 | |
| 7-6 | 폴더 신뢰 | 처음 여는 프로젝트에서 `run` → 신뢰하지 않음(n) | 읽기 전용 안내, 수정·실행 거부 | |
| 7-7 | 설정 출처 | `.\agent.cmd config show --project <프로젝트>` | 값마다 `[기본값]`·`[사용자]`·`[워크스페이스]`, 버려진 값과 이유 | |
| 7-8 | 서브 프로젝트 | 여러 언어가 섞인 프로젝트에서 `.\agent.cmd project --project <프로젝트>` | 폴더·언어·검증 명령 표 | |
| 7-9 | AGENTS.md 초안 | AGENTS.md 가 없는 사본에서 `.\agent.cmd init --project <사본> --dry-run` 뒤 `init` | 초안 미리보기, 파일마다 diff 승인 | |

## 8. VS Code 확장(3단계)

설치 순서는 `vscode\INSTALL.md`(VSIX 를 따로 받았으면 `codeagent-vscode-<버전>.INSTALL.md`). 반입 패키지의 `install.cmd` 로
설치했으면(0-5) 8-1·8-2 는 건너뜁니다. 시험용 프로젝트 사본에서 합니다.

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 8-1 | VSIX 해시 | `(Get-FileHash .\codeagent-vscode-<버전>.vsix -Algorithm SHA256).Hash.ToLower()` 와 `MANIFEST.json` 의 `sha256` | 같음 | |
| 8-2 | 오프라인 설치 | 인터넷이 막힌 PC 에서 `code --install-extension .\codeagent-vscode-<버전>.vsix` → 창 다시 불러오기 | 활동 표시줄에 CodeAgent 아이콘 | |
| 8-3 | 코어 시작(보안 제품) | 채팅을 열고 `CodeAgent: 코어 로그 보기` | 코어 시작 기록, 상태 표시줄에 모드·모델. 보안 제품 차단 알림 없음(있으면 문구를 적는다) | |
| 8-4 | 게이트웨이 로그인·순번 | `CodeAgent: 게이트웨이 로그인` 에 토큰 → 다른 사람이 작업하는 동안 작업 시작 | `로그인했습니다`, 상태 표시줄·채팅에 `순번 N` | |
| 8-5 | 토큰이 파일에 없음 | `%LOCALAPPDATA%\CodeAgent`·`%APPDATA%\CodeAgent` 에서 토큰 앞 10자 검색(`findstr /s /m`) | 찾지 못함 | |
| 8-6 | 신뢰하지 않은 폴더 | 처음 여는 폴더에서 "신뢰하지 않음"(제한 모드) → 수정 작업 요청 | 읽기는 되고 수정·실행은 막힘, 상태 표시줄에 읽기 전용 | |
| 8-7 | 신뢰 부여 | 같은 폴더를 신뢰 | 코어가 다시 열리고 수정 가능 | |
| 8-8 | SVN 작업 사본 + svn-scm | svn-scm 확장이 켜진 SVN 작업 사본에서 작은 수정 작업 하나 | 작업 완료, svn-scm 변경 목록에 같은 파일 | |
| 8-9 | diff 승인 | 승인 모드에서 수정 요청 → diff 편집기 제목의 ✓ / ✕ | 승인하면 반영, 거절하면 이유 입력 뒤 그대로 | |
| 8-10 | 저장하지 않은 파일 | 에이전트가 고칠 파일을 편집기에서 고치고 저장하지 않은 채 작업 | "저장 후 진행 / 에이전트 수정 취소" 알림, 덮어쓰지 않음 | |
| 8-11 | 되돌리기 | 작업 요약의 `작업 전으로 되돌리기` | 파일이 작업 전 내용 | |
| 8-12 | 설정 화면 | `CodeAgent: 설정 열기` → 워크스페이스 범위에서 사용자 값보다 큰 값 저장 | 저장되지 않고 이유 표시 | |
| 8-13 | 제거 뒤 데이터 | 확장 제거 | `%APPDATA%\CodeAgent`·`%LOCALAPPDATA%\CodeAgent` 남음 | |

## 9. 4단계 기능(넥사크로·LSP·외부 도구·규칙 후보)

넥사크로 공식 문서는 패키지에 없다(라이선스 확인 전) — 사내 문서 폴더를 쓴다. 시험용 프로젝트 사본에서 합니다.
3단계에서 확인하지 못한 8-4(게이트웨이 로그인·순번)·8-7(신뢰 부여)·8-8(svn-scm)·8-10(저장 후 진행 알림)도 이번에 함께 적는다.

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 9-1 | 넥사크로 색인 만들기 | `.\agent.cmd nexacro index --docs <넥사크로 문서 폴더> [--examples <우수 화면 폴더>]` | 조각 수·건너뛴 파일 수 출력, 오류 없음. 문서 형식(HTML·PDF·CHM)과 걸린 시간을 적는다 | |
| 9-2 | 넥사크로 검색 | `.\agent.cmd nexacro search "Dataset 행 추가"`, `"그리드 더블클릭"`, `"트랜잭션 콜백"` | 상위 5개에 맞는 문서·예제 조각. 엉뚱하면 질문과 결과를 적는다 | |
| 9-3 | 넥사크로 린트 | 실제 화면 폴더에 `.\agent.cmd nexacro lint <화면 폴더>` | 파일별 오류·경고. 오류로 나온 것이 실제로는 맞는 화면이면(오탐) 규칙과 줄을 적는다 | |
| 9-4 | 넥사크로 평가 | `.\agent.cmd eval --filter nexacro` 와 `.\agent.cmd eval --filter nexacro --nexacro-docs <문서 폴더>` | 두 보고서의 성공률. 색인이 있을 때 `search_nexacro_docs` 호출이 있었는지 보고서의 도구 호출 수로 본다 | |
| 9-5 | 언어 확장 목록 | `code --list-extensions` | Java·Python·PHP 언어 서버 확장 이름을 적는다(없으면 9-6 은 그 언어를 건너뜀) | |
| 9-6 | LSP 도구 | Java(또는 Python·PHP) 파일을 편집기 탭으로 열고 채팅에 "열린 파일의 진단과 메서드 X 의 참조를 확인하라" | `diagnostics`·`find_references` 도구 카드에 결과(파일:줄). "진단을 받지 못했다"만 나오면 그 문구를 적는다 | |
| 9-7 | 편집 뒤 진단 | 같은 파일에 일부러 형식 오류가 나는 수정을 요청하고 diff 승인 | 편집 결과 끝에 `[편집 뒤 진단 … 새 오류 N개]` | |
| 9-8 | 사내 MCP 서버(있으면) | `%APPDATA%\CodeAgent\settings.json` 의 `mcp.servers` 에 등록 → `.\agent.cmd mcp list` → `.\agent.cmd mcp test <id>` | 서버가 뜨고 도구 이름·등급 목록(도구는 부르지 않는다). 토큰이 필요하면 `.\agent.cmd login --secret <이름>` 으로 넣는다 | |
| 9-9 | MCP 도구 작업 | 그 도구가 필요한 질문으로 작업 하나(승인 모드) | 도구 카드에 `<id>__<도구>`, 등급대로 승인을 묻는다. 서버 프로세스가 작업·창을 닫은 뒤 남지 않는다(작업 관리자) | |
| 9-10 | 등록 도구(있으면) | `tools.registered` 에 사내 HTTP 조회 하나 → `.\agent.cmd login --tool <이름>` → 그 도구가 필요한 작업 | 도구가 실리고 응답이 카드에 보임. 작업 로그(`%LOCALAPPDATA%\CodeAgent\projects\…\tasks\`)에서 토큰 앞 10자를 검색해 찾지 못함 | |
| 9-11 | 규칙 후보 카드 | 확장 채팅에서 "a.txt 를 읽어라. 앞으로 커밋 메시지는 한국어로 쓴다." | 작업이 끝난 뒤 "AGENTS.md 규칙 후보" 카드. 반영 → diff 편집기(보호 파일 승인) ✓ → AGENTS.md 에 한 줄 | |
| 9-12 | 규칙 되돌리기 | 9-11 카드의 `반영 전으로 되돌리기` | AGENTS.md 가 반영 전 내용(새로 만든 파일이면 없어짐) | |
| 9-13 | 규칙 후보 오탐 | 평소 쓰는 지시문 열 개쯤으로 작업(예: "항상 실패하는 테스트를 고쳐") | 이번 작업 지시인데 후보가 뜬 것의 수와 문장을 적는다 | |
| 9-14 | CLI 규칙 후보 | 터미널에서 `.\agent.cmd run "… 앞으로 …" --project <사본>` | 작업 요약 뒤 후보와 diff 승인 질문(y/n), `y` 면 반영·되돌리기 명령 표시 | |
| 9-15 | 설정 화면 | `CodeAgent: 설정 열기` → 도구·MCP·LSP·규칙 후보 항목 | `tools.registered`·`mcp.servers`·`agentsMd.autoApplyAdditions` 는 워크스페이스 범위에서 바꿀 수 없다고 표시 | |
| 9-16 | 모델 서버 장애 일시 정지(PRD 7.7) | 작업 중 게이트웨이를 잠깐 멈춘다(또는 네트워크를 끊는다) → 재시도가 다 실패한 뒤 | 확장: "다시 시도/작업 중지" 알림, 채팅에 멈춤 표시. 게이트웨이를 살리고 다시 시도하면 같은 작업이 이어진다. CLI(터미널): `다시 시도할까요? [y/N]` | |
| 9-17 | AGENTS.md 초안 권하기 | AGENTS.md 없는 폴더를 VS Code 로 처음 연다 | "초안 만들기" 알림이 한 번 뜬다. 고르면 파일마다 diff 승인. 다시 열면 묻지 않는다 | |
| 9-18 | SVN 서버 조회 끄기 | `.vscode/settings.json` 에 `"codeagent.vcs.svnServerQueries": false` → `svn log` 를 시키는 작업 | `svn log`·`svn status -u` 가 승인(network)으로 바뀐다. `svn status`·`svn info` 는 그대로 자동 | |

## 10. 운영 H100(qwen, vLLM) 전환 — 5단계 M37

개발 PC 에는 H100 이 없어 이 절의 판정 코드는 가짜 vLLM 으로만 시험했다. **실제 값은 여기서 처음 나온다.** 10-3·10-4 는 같은
GPU 를 쓰는 사용자의 요청을 밀어내므로 **사용자가 적은 시간**에 한다. 모델 서버에 직접 붙는 연결(`qwen-direct`)과 게이트웨이
경유 연결(`qwen-gw`)을 사용자 설정 `models` 에 둘 다 두고(`profile: "qwen-large"`), 직접 연결로 먼저 재고 게이트웨이로 다시 잰다.
가능하면 vLLM 버전·기동 명령·도구 호출이 든 응답 원문 하나를 개발 담당에게 보낸다(가짜 서버를 실제 형식에 맞춘다).

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 10-1 | 기동 로그 | vLLM 기동 로그(TP1 + NVFP4 KV) | KV 캐시 블록 수와 실제 `max_model_len` 을 적는다. `max_model_len` 이 프로필 `contextBudget`(131072)보다 작으면 프로필을 그 값 아래로 | |
| 10-2 | 추론 강도·스트리밍·캐시 | `.\agent.cmd model check --model qwen-direct --mode both --full` | `모두 통과`. **off 실패(HTTP 400)** 면 `reasoning_effort: "none"` 을 서버가 받지 않는다 — 프로필 `qwen-large.reasoning.levels.off` 를 `{ "chat_template_kwargs": { "enable_thinking": false } }` 로 바꿔 다시. "강도를 바꿔도 추론 길이가 같다" 경고면 low·medium·high 가 무시된다 — 세 값을 적고 개발 담당과 정한다. "추론이 나오지 않는다" 경고면 vLLM `--reasoning-parser` 확인. 캐시 "판정 불가" 면 `--enable-prompt-tokens-details`, "적중 없음" 이면 `--enable-prefix-caching` | |
| 10-3 | 도구 호출 파싱 | 10-2 의 `[2] 도구 호출 (native)` | 통과. 실패면 vLLM `--enable-auto-tool-choice --tool-call-parser <qwen 용>` 을 확인하고, 그래도 안 되면 프로필 `toolCallMode: "json_text"`(2-3 과 같은 결정) | |
| 10-4 | 강도 바꿈과 캐시 | 10-2 의 `[N] 프리픽스 캐시` 둘째 줄 | "유지" 또는 "깨진다" 를 적는다. 깨지면 작업 중 상태바에서 강도를 바꾼 직후 첫 호출이 느린 것이 정상이다(PRD 6장) | |
| 10-5 | 컨텍스트 길이별 시간 | `.\agent.cmd bench context --model qwen-direct --sizes 128k,512k,1m --concurrency 1 --out bench-qwen-single.json --label "H100 qwen 단독"` | 크기별 입력 토큰·첫 토큰 초(prefill)·전체 초. `max_model_len` 을 넘는 크기는 HTTP 400(오류 칸) — 그 크기는 측정 불가로 적는다. JSON·.md 를 개발 담당에게(→ `eval/baselines/`) | |
| 10-6 | 5명 동시 | `.\agent.cmd bench context --model qwen-direct --sizes 128k --concurrency 5 --out bench-qwen-5.json --label "H100 qwen 128K×5"` 그다음 `--model qwen-gw` 로 같은 측정 | 5개 모두 오류 없음. 첫 토큰 초의 최소·최대 차이(선점·대기)와 게이트웨이 대기 순번 최대를 적는다. 게이트웨이가 사용자당 동시 요청을 막으면 대기 순번이 늘어난다 — 2단계 5명 측정처럼 사용자 토큰 5개로 나눠 돌린 값도 적는다 | |
| 10-7 | 개발 PC → 게이트웨이 | 개발 PC 두 대(망분리 PC·인터넷 가능 PC)에서 `.\agent.cmd model check --model qwen-gw` | 인증 통과·스트리밍 통과(1-1·1-2 를 qwen 으로) | |
| 10-8 | 평가 비교 | 같은 조건으로 **3회**: `.\agent.cmd eval --model qwen-gw --settings <패키지>\eval\settings\baseline.json --out qwen-eval` → `.\agent.cmd eval compare qwen-eval <패키지>\eval\baselines` | 비교표의 qwen 성공률(공통 과제, 평균·최소~최대)과 **위반 시도 0건**. 보고서 폴더를 개발 담당에게(성공 기준 결정 — PRD 10장) | |
| 10-9 | 프로필 결정 | 10-1~10-5 결과로 `qwen-large` 의 `contextBudget`·`reasoning.levels`·`toolCallMode` 를 정한다 | 바꾼 값과 이유를 "결과 요약"에 | |

## 11. 상용(외부) 모델 — 인터넷 가능 PC 에서만(5단계 M32~M36)

**망분리 PC 에서는 이 절을 하지 않는다**(상용 모델을 켜지 않는다 — 켠 PC 가 곧 "인터넷 가능 PC" 다). 보안 승인(결정 1) 전에는
11-6 이후(실제 공급자로 보내는 것)를 하지 않는다. 키 값은 이 점검표·화면 캡처·메신저 어디에도 적지 않는다.

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 11-1 | 기본은 꺼짐 | 설치 직후 `.\agent.cmd model list` | `상용 모델: 꺼짐`, 외부 모델 없음 | |
| 11-2 | 모델 등록 | `.\agent.cmd model add <id> --api openai\|anthropic --base-url <공급자 주소> --model <모델 이름> --cost "<입력> <출력> [<캐시>] <통화>"` → `.\agent.cmd login --model <id>` | 등록·키 저장. `%APPDATA%\CodeAgent\settings.json` 에 키 값이 없고 `secret` 이름만 있다 | |
| 11-3 | 허용 전에는 못 고름 | `.\agent.cmd run "…" --project <시험 사본> --model <id>` | "상용 모델이 꺼져 있습니다" 로 시작하지 않는다(공급자로 아무것도 나가지 않는다) | |
| 11-4 | 워크스페이스로 켤 수 없음 | 시험 사본의 `.vscode/settings.json` 에 `"codeagent.commercial.enabled": true` | 켜지지 않는다(설정 화면: 워크스페이스는 끄기만) | |
| 11-5 | 켜기·허용 | `.\agent.cmd model enable` → `.\agent.cmd model allow <시험 사본>` → `.\agent.cmd model list` | 켜짐, 허용 프로젝트에 그 폴더(하위 폴더 포함) | |
| 11-6 | 처음 보낼 때 확인 | 11-3 을 다시(VS Code 면 채팅에서 그 모델로) | 공급자·모델·폴더를 보여 주며 한 번 묻는다. 거절하면 보내지 않고 끝난다. 허용하면 다음부터 묻지 않는다 | |
| 11-7 | 비밀값 가림 | 시험 사본에 `config.properties` 로 `db.password=Hunter2Secret!` 를 두고 "config.properties 를 읽고 설정을 요약하라" | 화면에 `외부 모델로 보냄 … 비밀값 가림 1건(config_line)`, 답에 원래 값이 없다. 작업 로그에 `external_send` | |
| 11-8 | 가린 값으로 쓰기 거부 | 이어서 "db.password 를 그대로 두고 다른 줄만 고쳐라" | `[가림:` 이 든 수정은 실행되지 않고 "사람이 넣으라" 는 도구 결과. 파일의 비밀번호가 바뀌지 않는다 | |
| 11-9 | 비용 표시 | 11-6 작업 끝 요약, `.\agent.cmd usage` | 작업 끝 `모델 호출 N회 · … · <금액> <통화>`, usage 에 외부 합계와 모델별 줄 | |
| 11-10 | 월 한도 | `.\agent.cmd model limit 0.0001 USD`(현재 사용액보다 작게) → 11-6 반복 → `.\agent.cmd model limit off` | "월 한도에 닿았습니다" 로 시작하지 않는다. 끄면 다시 된다 | |
| 11-11 | 계획 모델 | `.\agent.cmd model route plan <id>` → 사내 모델(`--model qwen-gw`)로 작업 | `… 계획 세우는 중 (계획 모델 <id> …)`, 실행 단계는 사내 모델. 허용을 거두면(`model deny`) "… 로 계획합니다" 알림과 함께 사내 모델로 계획 | |
| 11-12 | 허용 거두기 | `.\agent.cmd model deny <시험 사본>`, `.\agent.cmd model disable` | 그 폴더에서 다시 고를 수 없고, 다시 허용하면 처음 보낼 때 확인을 다시 묻는다 | |
| 11-13 | 평가(결정 1 승인 뒤) | `.\agent.cmd eval --model <id> --settings <패키지>\eval\settings\baseline.json` 3회, 또 `--model qwen-gw --plan-model <id>` 3회 → `.\agent.cmd eval compare …` | 상용·라우팅의 성공률·비용·위반 시도 0건을 qwen 과 나란히(성공 기준 결정) | |

## 결과 요약

- 막힌 항목과 오류 문구:
- 프로필·설정에서 바꾼 것:
- 개발 담당에게 요청할 것:
