# 코딩 에이전트

설계 문서: [PRD](코딩%20에이전트%20기획서%20(PRD)%20초안.md) v0.3 · [1단계 구현 계획](1단계%20구현%20계획.md) · [2단계 구현 계획](2단계%20구현%20계획.md)

## 구조

```
packages/core   에이전트 코어(설정·모델·파일·셸·정책·체크포인트·형상 관리·에이전트 루프)
packages/cli    명령줄 진입점(codeagent run·checkpoint·eval·model check·verify-install)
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
npm run cli -- eval [--filter <글자>]                         # 평가 과제 일괄 실행(보고서는 데이터 폴더의 eval\)
npm run package        # 반입 패키지 release\codeagent-<버전>-win-x64.zip (커밋한 상태에서, vendor:fetch 먼저)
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

## 파일 위치 규칙

- 사용자 설정: `%APPDATA%\CodeAgent\settings.json`
- 프로젝트별 데이터(체크포인트·로그): `%LOCALAPPDATA%\CodeAgent\projects\<프로젝트 ID>\`
- 프로젝트 폴더에는 아무것도 만들지 않는다. `CODEAGENT_HOME` 을 주면 설정·데이터를 그 아래 `config\`·`data\` 로 옮긴다.
