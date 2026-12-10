# 코딩 에이전트

설계 문서: [PRD](코딩%20에이전트%20기획서%20(PRD)%20초안.md) v0.6.1 · [1단계 구현 계획](1단계%20구현%20계획.md) · [2단계 구현 계획](2단계%20구현%20계획.md)

## 구조

```
packages/core   에이전트 코어(설정·모델·파일·셸·정책·체크포인트·형상 관리·에이전트 루프)
packages/cli    명령줄 진입점(codeagent run·checkpoint·eval·model check|add|remove|cost|limit|route|allow|deny|list·usage·bench context·verify-install·vscode install)
packages/eval   평가 하네스(과제 읽기·실행·채점·보고서)
eval/tasks      평가 과제(언어 7종 × 3). eval/baselines 는 기준선 보고서
docs/package    반입 패키지에 넣는 README·반입 후 점검 목록
scripts/        vendor.mjs — node.exe·MinGit 받기·확인 / package.mjs — 반입 패키지 만들기
vendor/         vendor.lock.json(버전·SHA-256 고정). 받은 파일은 저장소에 넣지 않는다.
```

## 명령

```powershell
npm install
npm run check          # lint → typecheck → build → test
npm run cli -- --version
npm run cli -- paths --project <폴더>
npm run cli -- model check     # 모델 연결·도구 호출(native·json_text)을 실제 서버로 확인(반입 후 점검에도 쓴다)
npm run vendor:fetch   # node.exe·MinGit 받기(SHA-256 확인 후 vendor/ 에 풀기, Windows 전용)
npm run vendor:verify  # 풀린 실행 파일이 고정 버전인지 확인
npm run cli -- run "<지시>" --project <폴더> [--mode auto]   # 에이전트 작업 하나
npm run cli -- config show [키] --project <폴더>               # 유효 설정과 출처(기본값·사용자·워크스페이스)
npm run cli -- trust add|remove|list [폴더]                   # 신뢰 폴더(신뢰하지 않으면 읽기 전용)
npm run cli -- eval [--filter <글자>]                         # 평가 과제 일괄 실행(보고서는 데이터 폴더의 eval\)
npm run package        # 반입 패키지 release\codeagent-<버전>-win-x64.zip — VS Code 확장(.vsix)·install.cmd 포함 (커밋한 상태에서, vendor:fetch 먼저)
```

## 모델 설정

설정 파일이 없으면 기본값(개발 PC 로컬 Ollama `gemma4:e4b`)을 쓴다. 반입 뒤에는 설정 파일에서 모델 주소만 바꾼다.
설정 파일은 기본값 위에 합쳐진다(`profiles`·`languages` 는 키별, 나머지는 통째로). 기본값은 `packages/core/src/config/defaults.ts`.

```json
{
  "defaultModel": "server-qwen",
  "models": [
    { "id": "server-qwen", "baseUrl": "https://<모델 서버>/v1", "model": "qwen4-35b-a3b-fp8", "profile": "qwen-large", "external": false }
  ]
}
```

## 워크스페이스 설정과 폴더 신뢰

프로젝트의 `.vscode\settings.json` 에 `"codeagent": { … }`(또는 `"codeagent.files.ignore": [...]` 처럼 점으로 이은 키)를 두면
사용자 설정 위에 얹는다. 워크스페이스는 **좁히기만** 한다: 보호 파일·무시 목록은 더하기만, 검증 명령·환경변수는 빼기만,
상한 값은 낮추기만, 모델은 사용자 설정에 있는 것 중에서 고르기만(`allowedModels` 로 목록을 줄일 수도 있다), 자동 모드는 켤 수 없고
`policy.allowAuto: false` 로 막을 수만 있다(허용 명령 목록 `policy.allowedCommands` 는 빼기만, 쓰기 금지 경로 `files.forbiddenPaths` 는 더하기만)(VS Code 상태바 목록에도 그 범위만 나온다). 규칙은
`packages/core/src/config/narrow.ts`. 처음 여는 폴더는 신뢰할지 묻고, 신뢰하지 않으면 읽기 전용이며 워크스페이스 설정도 읽지 않는다.

## 파일 위치 규칙

- 사용자 설정: `%APPDATA%\CodeAgent\settings.json`
- 프로젝트별 데이터(체크포인트·로그): `%LOCALAPPDATA%\CodeAgent\projects\<프로젝트 ID>\`
- 프로젝트 폴더에는 아무것도 만들지 않는다. `CODEAGENT_HOME` 을 주면 설정·데이터를 그 아래 `config\`·`data\` 로 옮긴다.
