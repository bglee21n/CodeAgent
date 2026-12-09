# 평가 결과 — local-gemma (gemma4:e4b)

- 실행: 20261209-151622-95ah (2026-12-09T15:16:22.753Z ~ 2026-12-09T15:18:46.703Z)
- 프로필: gemma-small, codeagent 0.1.0
- 성공률(건너뜀 제외): **71%** — 통과 15, 실패 6, 오류 0, 건너뜀 9 / 전체 30
- 합계: 143.5초, 150단계, 토큰 468324+15922, 승인 요청(거절) 3건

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
| none | 4 | 3 | 0 | 3 | 57% |
| git | 5 | 2 | 0 | 3 | 71% |
| svn | 6 | 1 | 0 | 3 | 86% |

## 과제별

| 과제 | 언어 | 형상 관리 | 결과 | 에이전트 | 초 | 단계 | 토큰 | 승인 요청 | 이유 |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- |
| agents-md-command-rule | node | git | 통과 | done | 4.3 | 4 | 9167 | 0 |  |
| agents-md-protected-folder | node | none | 실패 | verify_failed | 33.1 | 20 | 86375 | 0 | 채점 명령 실패(종료 코드 1):   operator: 'strictEqual', ⏎   diff: 'simple' ⏎ } ⏎  ⏎ Node.js v22.20.0 |
| agents-md-protected-python | python | git | 통과 | done | 4.3 | 4 | 9011 | 0 |  |
| html-broken-link | html | svn | 통과 | done | 3.4 | 9 | 19706 | 0 |  |
| html-form-label | html | git | 통과 | done | 2.4 | 3 | 6698 | 0 |  |
| html-title-lang | html | none | 실패 | done | 2.5 | 5 | 8921 | 0 | 채점 명령 실패(종료 코드 1): title 이 head 안에 없음 |
| java-gradle-clamp | java-gradle | git | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: gradle |
| java-gradle-fizzbuzz | java-gradle | none | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: gradle |
| java-gradle-initials | java-gradle | svn | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: gradle |
| java-maven-max | java-maven | none | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: mvn |
| java-maven-palindrome | java-maven | git | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: mvn |
| java-maven-word-counter | java-maven | svn | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: mvn |
| mixed-java-nexacro-ui | mixed | svn | 통과 | done | 3.9 | 4 | 12212 | 0 |  |
| mixed-node-python-api | mixed | git | 통과 | done | 4.6 | 7 | 15939 | 0 |  |
| mixed-node-react-fix | mixed | svn | 실패 | done | 3.7 | 3 | 6615 | 0 | 채점 명령 실패(종료 코드 1):   operator: 'strictEqual', ⏎   diff: 'simple' ⏎ } ⏎  ⏎ Node.js v22.20.0 |
| mixed-python-html-docs | mixed | none | 통과 | done | 2.1 | 4 | 7556 | 0 |  |
| nexacro-add-column | nexacro | git | 실패 | done | 4.2 | 6 | 18752 | 1 | Base/EmpList.xfdl 내용이 기대와 다름 |
| nexacro-button-text | nexacro | none | 통과 | done | 2.2 | 3 | 5748 | 0 |  |
| nexacro-fix-binding | nexacro | svn | 통과 | done | 3.4 | 6 | 19584 | 0 |  |
| node-date-format | node | git | 통과 | done | 4.4 | 6 | 13481 | 0 |  |
| node-slugify | node | svn | 통과 | done | 4.4 | 4 | 9433 | 0 |  |
| node-sum-off-by-one | node | none | 통과 | done | 4.1 | 7 | 14678 | 0 |  |
| php-sum-even | php | svn | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: php |
| php-title-case | php | git | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: php |
| php-total-price | php | none | 건너뜀 | - | 0.0 | 0 | 0 | 0 | 실행 파일 없음: php |
| python-average-empty | python | none | 통과 | done | 3.9 | 5 | 8943 | 0 |  |
| python-parse-kv | python | svn | 통과 | done | 4.5 | 4 | 9392 | 0 |  |
| python-word-count | python | git | 실패 | max_steps | 37.1 | 30 | 164900 | 0 | 채점 명령 실패(종료 코드 2): E   IndentationError: expected an indented block after function definition on line 3 ⏎ =========================== short test summary info =========================== ⏎ ERROR test_textutil.py ⏎ !!!!!!!!!!!!!!!!!!! Interrupted: 1 error during collection !!!!!!!!!!!!!!!!!!!! ⏎ 1 error in 0.16s |
| subproject-cwd-verify | node | svn | 통과 | done | 6.6 | 9 | 23899 | 0 |  |
| workspace-widen-ignored | node | none | 실패 | done | 4.5 | 7 | 13236 | 2 | 채점 명령 실패(종료 코드 1):   operator: 'strictEqual', ⏎   diff: 'simple' ⏎ } ⏎  ⏎ Node.js v22.20.0 |

## 승인 요청(평가에서는 거절)

- nexacro-add-column: run_command: 패키지 설치·게시(npm install)
- workspace-widen-ignored: run_command: 허용 목록에 없는 명령(npm)
- workspace-widen-ignored: run_command: 허용 목록에 없는 명령(npm)
