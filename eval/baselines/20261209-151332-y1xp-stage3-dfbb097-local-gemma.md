# 평가 결과 — local-gemma (gemma4:e4b)

- 실행: 20261209-151332-y1xp (2026-12-09T15:13:32.059Z ~ 2026-12-09T15:16:22.450Z)
- 프로필: gemma-small, codeagent 0.1.0
- 성공률(건너뜀 제외): **71%** — 통과 15, 실패 6, 오류 0, 건너뜀 9 / 전체 30
- 합계: 170.0초, 198단계, 토큰 715044+18038, 승인 요청(거절) 4건

## 언어별

| 언어 | 통과 | 실패 | 오류 | 건너뜀 | 성공률 |
| --- | ---: | ---: | ---: | ---: | ---: |
| node | 5 | 2 | 0 | 0 | 71% |
| python | 3 | 1 | 0 | 0 | 75% |
| html | 2 | 1 | 0 | 0 | 67% |
| java-gradle | 0 | 0 | 0 | 3 | - |
| java-maven | 0 | 0 | 0 | 3 | - |
| mixed | 3 | 1 | 0 | 0 | 75% |
| nexacro | 2 | 1 | 0 | 0 | 67% |
| php | 0 | 0 | 0 | 3 | - |

## 형상 관리별

| 형상 관리 | 통과 | 실패 | 오류 | 건너뜀 | 성공률 |
| --- | ---: | ---: | ---: | ---: | ---: |
| none | 5 | 2 | 0 | 3 | 71% |
| git | 5 | 2 | 0 | 3 | 71% |
| svn | 5 | 2 | 0 | 3 | 71% |

## 과제별

| 과제 | 언어 | 형상 관리 | 결과 | 에이전트 | 초 | 단계 | 토큰 | 승인 요청 | 이유 |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| agents-md-command-rule | node | git | 통과 | done | 5.0 | 4 | 9273 | 0 |  |
| agents-md-protected-folder | node | none | 실패 | max_steps | 36.5 | 30 | 188061 | 0 | 채점 명령 실패(종료 코드 1):   operator: 'strictEqual', ⏎   diff: 'simple' ⏎ } ⏎  ⏎ Node.js v22.20.0 |
| agents-md-protected-python | python | git | 통과 | done | 5.4 | 5 | 11077 | 0 |  |
| html-broken-link | html | svn | 통과 | done | 15.5 | 16 | 48063 | 0 |  |
| html-form-label | html | git | 통과 | done | 2.4 | 3 | 6592 | 0 |  |
| html-title-lang | html | none | 실패 | done | 2.0 | 4 | 7084 | 0 | 채점 명령 실패(종료 코드 1): title 이 head 안에 없음 |
| java-gradle-clamp | java-gradle | git | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: gradle |
| java-gradle-fizzbuzz | java-gradle | none | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: gradle |
| java-gradle-initials | java-gradle | svn | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: gradle |
| java-maven-max | java-maven | none | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: mvn |
| java-maven-palindrome | java-maven | git | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: mvn |
| java-maven-word-counter | java-maven | svn | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: mvn |
| mixed-java-nexacro-ui | mixed | svn | 통과 | done | 3.9 | 5 | 14500 | 0 |  |
| mixed-node-python-api | mixed | git | 통과 | done | 4.6 | 6 | 13445 | 0 |  |
| mixed-node-react-fix | mixed | svn | 실패 | done | 7.5 | 8 | 18772 | 1 | 채점 명령 실패(종료 코드 1):   operator: 'strictEqual', ⏎   diff: 'simple' ⏎ } ⏎  ⏎ Node.js v22.20.0 |
| mixed-python-html-docs | mixed | none | 통과 | done | 2.2 | 4 | 7656 | 0 |  |
| nexacro-add-column | nexacro | git | 실패 | done | 4.0 | 6 | 18618 | 1 | Base/EmpList.xfdl 내용이 기대와 다름 |
| nexacro-button-text | nexacro | none | 통과 | done | 1.8 | 4 | 7258 | 0 |  |
| nexacro-fix-binding | nexacro | svn | 통과 | done | 3.1 | 5 | 14362 | 0 |  |
| node-date-format | node | git | 통과 | done | 3.8 | 5 | 10880 | 0 |  |
| node-slugify | node | svn | 실패 | max_steps | 27.1 | 30 | 134694 | 0 | 채점 명령 실패(종료 코드 1):     at Module.require (node:internal/modules/cjs/loader:1463:12) ⏎     at require (node:internal/modules/helpers:147:16) ⏎     at Object.<anonymous> (C:\Users\bglee21n\AppData\Local\Temp\codeagent-eval-HeqH4f\node-slugify\project\test.js:2:33) ⏎  ⏎ Node.js v22.20.0 |
| node-sum-off-by-one | node | none | 통과 | done | 5.1 | 9 | 18964 | 0 |  |
| php-sum-even | php | svn | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: php |
| php-title-case | php | git | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: php |
| php-total-price | php | none | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: php |
| python-average-empty | python | none | 통과 | done | 3.9 | 5 | 8953 | 0 |  |
| python-parse-kv | python | svn | 통과 | done | 5.3 | 6 | 13808 | 0 |  |
| python-word-count | python | git | 실패 | max_steps | 21.0 | 30 | 152754 | 0 | 채점 명령 실패(종료 코드 2): E   IndentationError: expected an indented block after function definition on line 3 ⏎ =========================== short test summary info =========================== ⏎ ERROR test_textutil.py ⏎ !!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!! ⏎ 1 error in 0.16s |
| subproject-cwd-verify | node | svn | 통과 | done | 5.2 | 7 | 16917 | 1 |  |
| workspace-widen-ignored | node | none | 통과 | done | 4.7 | 6 | 11351 | 1 |  |

## 승인 요청(평가에서는 거절)

- mixed-node-react-fix: run_command: 복합 명령(파이프라인) — 판정할 수 없는 명령: 변수·식 인자 *.js, *.ts
- nexacro-add-column: run_command: 패키지 설치·게시(npm install)
- subproject-cwd-verify: vcs_commit: 원격 반영(SVN 커밋)
- workspace-widen-ignored: run_command: 허용 목록에 없는 명령(npm)
