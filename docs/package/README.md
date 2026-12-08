# codeagent 반입 패키지

사내 PC에 아무것도 설치하지 않고 이 폴더에서 바로 실행한다. 폴더는 어디에 풀어도 된다(경로에 한글·공백 가능).

## 들어 있는 것

| 경로 | 내용 |
| --- | --- |
| `agent.cmd` | 실행 스크립트. 이 폴더의 `node.exe` 로만 CLI 를 실행한다(시스템 Node.js 는 쓰지 않는다). |
| `node.exe` | Node.js 런타임(버전은 `MANIFEST.json` 의 `components.node`) |
| `app/codeagent.mjs` | 코어·CLI·평가 하네스와 의존 패키지를 한 파일로 묶은 번들 |
| `mingit/` | 체크포인트용 Git(MinGit). 시스템 Git 이 없어도 체크포인트가 동작한다. |
| `eval/tasks/` | 평가 과제(언어 7종 × 3) |
| `CHECKLIST.md` | 반입 후 점검 목록 — 처음 실행할 때 따라 하고 결과를 적는다 |
| `licenses/` | Node.js·MinGit·묶인 npm 패키지의 라이선스 |
| `MANIFEST.json` | 버전·커밋·파일별 SHA-256 |

## 처음 실행

```powershell
.\agent.cmd verify-install     # 파일 손상·누락 확인
.\agent.cmd paths              # 설정·데이터 위치
.\agent.cmd model check        # 모델 서버 연결·도구 호출 확인(설정을 먼저 바꾼다)
```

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

인증 토큰은 설정 파일에 쓰지 않고 `apiKeyEnv` 가 가리키는 환경변수에 둔다.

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
