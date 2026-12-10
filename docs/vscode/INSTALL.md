# CodeAgent VS Code 확장 — 설치 안내

사내 PC(Windows, 인터넷 없음)에 확장을 설치하고 처음 점검하는 순서입니다. 점검 결과는
반입 패키지의 `CHECKLIST.md` 8절 표에 적어 개발 담당에게 돌려줍니다.

## 반입물

CLI 반입 패키지(`codeagent-<버전>-win-x64.zip`)의 `vscode\` 에도 같은 VSIX 가 들어 있습니다. 그 경우 패키지 폴더의
`install.cmd` 가 해시 확인과 설치(확장이 없거나 이전 버전일 때만)를 한 번에 하므로 1·2절은 건너뜁니다.

| 파일 | 내용 |
| --- | --- |
| `codeagent-vscode-<버전>.vsix` | 확장 하나에 전부(확장 본체·코어·MinGit·라이선스). 설치 뒤 아무것도 내려받지 않습니다. |
| `codeagent-vscode-<버전>.MANIFEST.json` | VSIX 와 안의 파일마다 SHA-256 |
| `codeagent-vscode-<버전>.INSTALL.md` | 이 문서 |

필요한 VS Code: **1.102 이상**(Windows x64). 확장은 VS Code 에 들어 있는 Node 로 코어를 띄우므로 Node 를 따로 깔 필요가 없습니다.

## 1. 해시 확인

```powershell
(Get-FileHash .\codeagent-vscode-<버전>.vsix -Algorithm SHA256).Hash.ToLower()
```

`MANIFEST.json` 의 `sha256` 과 같아야 합니다. 다르면 설치하지 말고 다시 받습니다.

## 2. 설치(오프라인)

```powershell
code --install-extension .\codeagent-vscode-<버전>.vsix
```

또는 VS Code 확장 보기(Ctrl+Shift+X) → `…` → **VSIX에서 설치**. 설치 뒤 창을 다시 불러옵니다(`Developer: Reload Window`).
이전 버전이 있으면 그대로 덮어 설치합니다 — 설정·토큰·작업 기록은 남습니다.

## 3. 처음 설정

1. 왼쪽 활동 표시줄의 CodeAgent 아이콘으로 채팅을 엽니다.
2. 명령 팔레트(Ctrl+Shift+P) → `CodeAgent: 설정 열기`. **사용자** 범위의 `models` 에 사내 모델 연결을 넣습니다
   (CLI 를 쓰던 PC 면 `%APPDATA%\CodeAgent\settings.json` 을 그대로 읽습니다 — 다시 넣을 필요 없음).
3. 게이트웨이를 거치는 모델(연결에 `"secret"`)이면 `CodeAgent: 게이트웨이 로그인` 에 받은 토큰을 넣습니다.
   토큰은 VS Code SecretStorage 에만 저장됩니다. CLI 로 로그인해 둔 토큰이 있으면 한 번 가져올지 묻습니다.
4. 폴더를 신뢰하지 않으면 읽기 전용입니다(VS Code 의 Workspace Trust). 신뢰하면 코어가 다시 열립니다.
5. 프로젝트별 제한은 **워크스페이스** 범위(`.vscode/settings.json` 의 `codeagent.*`)에서 — 사용자 설정을 좁히기만 합니다.

## 4. 데이터 위치

| 무엇 | 위치 |
| --- | --- |
| 사용자 설정·AGENTS.md 템플릿 | `%APPDATA%\CodeAgent\` (CLI 와 같다) |
| 작업 로그·체크포인트 | `%LOCALAPPDATA%\CodeAgent\` (CLI 와 같다) |
| 토큰 | VS Code SecretStorage(`codeagent.secret.<이름>`) |

확장을 제거해도 위 폴더는 남습니다(설정·기록 보존). 지우려면 직접 지웁니다.

## 5. 화면과 단축키

| 무엇 | 어디서 |
| --- | --- |
| 새 대화 · 지난 작업 · 설정 · 코어 로그 | 채팅 보기 제목 줄의 아이콘 |
| 채팅 입력으로 가기 | `Ctrl+L` (VS Code 기본 '줄 선택 넓히기' 대신) |
| diff 편집기에서 승인 · 거절 | `Ctrl+Shift+Enter` · `Ctrl+Shift+Backspace` (편집기 제목 줄의 ✓ · ✗ 와 같다) |
| 답변의 코드 복사 | 코드 블록 오른쪽 위 `복사` |

답변의 마크다운(제목·목록·코드)은 서식대로 보이고, 답변에 든 HTML 은 글자 그대로 보입니다(실행하지 않음).

## 6. 문제가 생기면

- `CodeAgent: 코어 로그 보기` — 코어 프로세스 시작·종료·오류.
- 코어가 뜨지 않으면 보안 제품이 `Code.exe` 의 자식 프로세스(`ELECTRON_RUN_AS_NODE`)를 막는지 봅니다(점검표 8-3).
- 모델 응답이 없으면 상태 표시줄의 모델 항목과 대기 순번을 봅니다.
