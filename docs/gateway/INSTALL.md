# codeagent 모델 게이트웨이 — 설치와 점검

게이트웨이는 모델 서버(vLLM·Ollama) 앞에서 사용자 토큰을 확인하고, 요청을 줄 세우고(대기 순번 알림), 사용량을 남긴다.
OpenAI 호환 API 를 그대로 넘기므로 클라이언트는 `baseUrl` 만 게이트웨이로 바꾼다. 인터넷 연결이 필요 없다.

## 들어 있는 것

| 파일 | 내용 |
| --- | --- |
| `app/codeagent-gateway.mjs` | 게이트웨이(한 파일) |
| `node.exe` / `node` | 동봉 Node.js — 시스템 Node.js 는 쓰지 않는다 |
| `gateway.cmd` / `gateway.sh` | 실행 스크립트. 설정은 같은 폴더의 `gateway.json`(환경변수 `CODEAGENT_GATEWAY_CONFIG` 로 바꿀 수 있다) |
| `gateway.example.json` | 설정 예시 |
| `service/` | 서비스 등록 예시(Windows 작업 스케줄러 `register-task.ps1` / systemd `codeagent-gateway.service`) |
| `MANIFEST.json`, `licenses/` | 파일별 SHA-256, 라이선스 고지 |

아래 명령의 `gateway` 는 Windows 면 `.\gateway.cmd`, Linux 면 `./gateway.sh` 다.

## 설치

1. 압축을 푼다(Linux 예: `/opt/codeagent-gateway`). 폴더에 쓸 수 있는 사람은 관리자와 서비스 계정뿐이어야 한다(`tokens.json`·`logs/`).
2. `gateway.example.json` 을 `gateway.json` 으로 복사해 고친다.
   - `listen`: 개발자 PC 가 닿는 주소·포트. 같은 장비의 프록시 뒤라면 `127.0.0.1`.
   - `upstream.baseUrl`: 모델 서버의 `/v1` 주소. 상류에 키가 있으면 `upstream.apiKeyEnv` 에 **환경변수 이름**만 적는다.
   - `concurrency`: 동시에 상류로 보내는 요청 수(vLLM `max_num_seqs` 이하, 개발 PC 측정으로는 4 가 1 보다 2배 넘게 빠름).
   - `tls`: 직접 TLS 면 `{ "certFile": "...", "keyFile": "..." }`. 사내 프록시가 TLS 를 끝내면 비우고 `trustedProxies` 에 프록시 주소.
     `tls` 가 없는데 `listen.host` 가 `127.0.0.1`·`::1` 이 아니고 `trustedProxies` 도 비어 있으면 설정 오류로 기동하지 않는다
     (토큰이 평문으로 사내망을 지나지 않게, PRD 6장). 다른 장비의 프록시 뒤로 평문 http 를 열면 방화벽으로 프록시에서 온 접속만 받는다.
3. `gateway config check` 로 설정을 검사한다.
4. 사용자마다 토큰을 만든다: `gateway token add <사용자>` — 토큰은 **한 번만** 보인다. 파일(`tokens.json`)에는 해시만 남는다.
   토큰은 사용자에게 직접 전달하고, 사용자는 PC 에서 `agent.cmd login` 으로 넣는다(메일·메신저에 남기지 않는다).
5. 서비스로 등록한다.
   - Windows: 관리자 PowerShell 에서 `.\service\register-task.ps1 -Account <서비스 계정>`
   - Linux: `service/codeagent-gateway.service` 의 경로·계정을 맞춰 `/etc/systemd/system/` 에 넣고 `systemctl enable --now codeagent-gateway`
6. 재시작 판단은 `GET /healthz`(프로세스만), 상류까지의 확인은 `GET /readyz` 로 한다.

## 운영

- 토큰 폐기: `gateway token revoke <사용자>` — 재시작 없이 다음 요청부터 막힌다. 같은 사용자에게 `token add` 를 다시 하면 이전 토큰은 폐기된다.
- 토큰 목록: `gateway token list`(사용자·발급 시각만, 토큰은 보이지 않는다).
- 사용량: `logs/usage-YYYY-MM-DD.jsonl`(사용자·모델·대기 시간·처리 시간·토큰 수 — 질문·답 내용은 남기지 않는다), 접근 기록은 `logs/access-*.jsonl`.
  보존 일수(`logRetentionDays`)가 지나면 지운다.
- 대기열이 가득 차면(`maxQueue`) `503` 과 `Retry-After` 를 돌려주고, 클라이언트는 그 간격 뒤에 다시 보낸다.

## 설치 점검 목록

결과 칸을 채워 개발 담당에게 돌려준다.

- 점검일 / 점검자:
- 설치 장비(OS·주소):
- 패키지 버전·커밋(`MANIFEST.json` 의 `version`·`commit`):

| # | 확인 | 방법 | 기대 | 결과 |
| --- | --- | --- | --- | --- |
| 1 | 동봉 node 로 실행 | `gateway --help` | 사용법 출력(백신 격리·실행 차단 없음) | |
| 2 | 설정 검사 | `gateway config check` | 통과 | |
| 3 | 포트 | 개발자 PC 에서 `curl http://<주소>:<포트>/healthz`(TLS 면 https) | `{"status":"ok"}` | |
| 4 | 상류 | 게이트웨이 장비에서 `curl http://127.0.0.1:<포트>/readyz` | `ready` | |
| 5 | TLS | 개발자 PC 의 브라우저·`curl` 로 https 접속 | 인증서 경고 없음(사내 CA) | |
| 6 | 토큰 발급 | `gateway token add <사용자>` → 사용자 PC 에서 `agent.cmd login` | `사용자 <이름>` 출력 | |
| 7 | 틀린 토큰 | 사용자 PC 에서 토큰 한 글자를 바꿔 `agent.cmd login` | `토큰이 거부됐습니다(HTTP 401)` | |
| 8 | 상류 직접 접속 차단 | 개발자 PC 에서 모델 서버 주소(`upstream.baseUrl`)로 `curl .../models` | 연결 거부(게이트웨이만 열려 있어야 한다) | |
| 9 | 5명 동시 사용 | 사용자 5명이 동시에 `agent.cmd run …`(또는 `agent.cmd eval --filter node`) | 모두 끝남, 기다린 사람은 `대기 중 — 순번 N` 표시 | |
| 10 | 사용량 기록 | 9 뒤 `logs/usage-*.jsonl` | 사용자별 줄, 질문·답 내용 없음 | |
| 11 | 토큰이 로그에 없음 | `logs/` 와 `tokens.json` 에서 발급한 토큰 앞 10자 검색 | 찾지 못함 | |
| 12 | 로그 폴더 권한 | 일반 사용자 계정으로 `logs/`·`tokens.json` 읽기·쓰기 시도 | 거부 | |
| 13 | 재시작 | 서비스를 멈췄다 시작(또는 장비 재부팅) | 자동 시작, 토큰 그대로 유효 | |
| 14 | 폐기 | `gateway token revoke <사용자>` → 그 사용자 `agent.cmd queue` | `401` | |

막힌 항목과 오류 문구:
