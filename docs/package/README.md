# codeagent 반입 패키지

CLI 는 사내 PC에 아무것도 설치하지 않고 이 폴더에서 바로 실행한다. 폴더는 어디에 풀어도 된다(경로에 한글·공백 가능).
VS Code 확장도 함께 들어 있어, `install.cmd` 가 이 PC 의 VS Code 에 확장이 없으면 설치한다.

## 들어 있는 것

| 경로 | 내용 |
| --- | --- |
| `install.cmd` | 설치 스크립트. 파일 해시를 확인하고(`verify-install`), VS Code 확장이 없거나 이전 버전이면 설치한다(`vscode install`). |
| `agent.cmd` | 실행 스크립트. 이 폴더의 `node.exe` 로만 CLI 를 실행한다(시스템 Node.js 는 쓰지 않는다). |
| `node.exe` | Node.js 런타임(버전은 `MANIFEST.json` 의 `components.node`) |
| `app/codeagent.mjs` | 코어·CLI·평가 하네스와 의존 패키지를 한 파일로 묶은 번들 |
| `vscode/` | VS Code 확장(`codeagent-vscode-<버전>.vsix`)과 설치 안내(`INSTALL.md`) |
| `mingit/` | 체크포인트용 Git(MinGit). 시스템 Git 이 없어도 체크포인트가 동작한다. |
| `eval/tasks/` | 평가 과제 37개(언어 7종 × 3, 2단계 9개, 4단계 넥사크로 5개·도구 2개) |
| `eval/settings/` | 평가 비교용 사용자 설정 조각(`--settings`) — 기준선 조건, 넥사크로 린트 끔 |
| `CHECKLIST.md` | 반입 후 점검 목록 — 처음 실행할 때 따라 하고 결과를 적는다 |
| `licenses/` | Node.js·MinGit·묶인 npm 패키지의 라이선스 |
| `MANIFEST.json` | 버전·커밋·파일별 SHA-256 |

## 처음 실행

```powershell
.\install.cmd                  # 파일 손상·누락 확인 → VS Code 확장이 없으면 설치
.\agent.cmd paths              # 설정·데이터 위치
.\agent.cmd model check        # 모델 서버 연결·도구 호출 확인(설정을 먼저 바꾼다)
```

`install.cmd` 는 VS Code 를 PATH 의 `code` → 설치 기록(레지스트리) → 기본 설치 폴더 순으로 찾는다. 같은 버전 이상의
확장이 이미 있으면 건너뛰고, 이전 버전이면 새 버전으로 바꾼다. VS Code 를 찾지 못하면 위치를 직접 준다.

```powershell
.\install.cmd --code "D:\App\Microsoft VS Code"   # VS Code 설치 폴더(Code.exe 가 있는 곳)
.\install.cmd --dry-run                           # 설치하지 않고 찾은 것만 보여 준다
.\install.cmd --force                             # 같은 버전이 있어도 다시 설치
.\agent.cmd vscode install                        # 패키지 전체 해시 확인 없이 확장만(확장 파일 해시는 확인한다)
```

설치 뒤 열려 있는 VS Code 창은 다시 불러온다(명령 팔레트 → `Developer: Reload Window`). 확장 사용법은 `vscode\INSTALL.md`.

## 모델 서버 설정

`%APPDATA%\CodeAgent\settings.json` 을 만든다(없으면 개발 PC 기본값인 로컬 Ollama 로 접속을 시도한다).

```json
{
  "defaultModel": "server-qwen",
  "models": [
    {
      "id": "server-qwen",
      "baseUrl": "https://<모델 서버>/v1",
      "model": "<서버의 모델 이름>",
      "profile": "qwen-large",
      "external": false,
      "apiKeyEnv": "CODEAGENT_MODEL_KEY"
    }
  ]
}
```

인증 토큰은 설정 파일에 쓰지 않는다. 직접 접속하는 서버의 키는 `apiKeyEnv` 가 가리키는 환경변수에 둔다.

### 모델 게이트웨이를 거칠 때(2단계)

게이트웨이 관리자가 사용자마다 토큰(`cag_…`)을 발급한다. 연결에 `apiKeyEnv` 대신 `"secret": "team-gw"` 처럼 이름을 적고
토큰을 보관한다. 토큰은 Windows DPAPI 로 암호화돼 `%LOCALAPPDATA%\CodeAgent\secrets\` 에 남고, 같은 Windows 계정에서만 풀린다.

```powershell
.\agent.cmd login                # 토큰 입력(화면에 보이지 않는다) → 저장 → 게이트웨이에 확인
.\agent.cmd queue                # 처리 중·대기 건수와 내 요청 순번
.\agent.cmd model check          # "게이트웨이: 인증 통과" 와 사용량 반영을 확인한다
.\agent.cmd logout               # 저장한 토큰 지우기(PC 반납·토큰 재발급 때)
```

다른 사람이 쓰는 중이면 작업 중에 "대기 중 — 순번 N (앞에 M건)" 이 보이고, 차례가 오면 이어서 진행한다.

## 사용

```powershell
.\agent.cmd run "실패하는 테스트를 고쳐라" --project D:\work\my-project            # 승인 모드(기본)
.\agent.cmd run "..." --project D:\work\my-project --mode auto                    # 자동 모드
.\agent.cmd checkpoint list --project D:\work\my-project
.\agent.cmd checkpoint restore <id> --project D:\work\my-project
.\agent.cmd eval                                                                  # 평가 과제 전체
```

- 처음 여는 프로젝트 폴더는 신뢰할지 묻는다. 신뢰하지 않으면 그 작업은 읽기 전용이다(`.\agent.cmd trust add <폴더>` 로 미리 신뢰할 수 있다).
- 프로젝트별 설정은 `.vscode\settings.json` 의 `codeagent` 항목에 둔다(좁히기만 된다). 확인: `.\agent.cmd config show --project <폴더>`
- 체크포인트와 작업 로그는 `%LOCALAPPDATA%\CodeAgent\projects\<프로젝트 ID>\` 에 남는다. 프로젝트 폴더에는 아무것도 만들지 않는다.
- 평가 보고서는 `%LOCALAPPDATA%\CodeAgent\eval\` 에 `.json`·`.md` 로 남는다.
- 평가 채점 명령은 PATH 의 `node`·`python`·`mvn`·`gradle`·`php` 를 쓴다. 없는 도구의 과제는 건너뛴다.

## 4단계 기능

```powershell
.\agent.cmd nexacro index --docs D:\nexacro-docs --examples D:\good-screens   # 넥사크로 문서·예제 검색 색인(사용자 데이터 폴더)
.\agent.cmd nexacro search "Dataset 행 추가"                                     # 색인 확인
.\agent.cmd nexacro lint D:\work\ui\Base                                          # 화면 결정론적 검사(오류면 종료 코드 1)
.\agent.cmd mcp list                                                              # 설정한 MCP 서버의 도구·등급
.\agent.cmd login --secret <이름>                                                  # MCP 서버 secretEnv 토큰
.\agent.cmd login --tool <이름>                                                    # 등록 도구(http) 토큰
.\agent.cmd eval --filter nexacro --settings eval\settings\nexacro-no-lint.json    # 린트 끈 비교
```

- 넥사크로 색인이 있으면 넥사크로 프로젝트 작업에 `search_nexacro_docs` 도구가 실린다. 색인 파일 자체는 패키지에 넣지 않는다.
- 등록 도구(`tools.registered`)·MCP 서버(`mcp.servers`)·규칙 자동 반영(`agentsMd.autoApplyAdditions`)은 사용자 설정에만 쓸 수 있다.
- 지시문에 "앞으로·항상·절대…" 같은 표현이 있으면 작업이 끝난 뒤 AGENTS.md 규칙 후보를 묻는다(CLI 는 터미널에서 실행할 때만, 반영은 diff 승인).
