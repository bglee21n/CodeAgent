# 샘플 작업 규칙

> `codeagent init` 이 만든 초안이다. 팀 규칙에 맞게 고쳐 쓴다. AGENTS.md 는 보호 파일이라 에이전트가 고치려면 승인을 받는다.

- 폴더: .
- 언어: (감지 안 됨)

## 빌드·테스트·린트

- (빌드 단계가 없다)

## 코딩 규칙

- (팀의 코딩 규칙을 적는다)

## 수정 금지

- (없음)

## 금지 명령

- 원격 반영(`git push`, `svn commit`) — 사용자가 직접 한다

## 참조 문서

- `README.md`

## 서브 프로젝트

각 폴더의 AGENTS.md 가 그 폴더의 규칙이다. 충돌하면 가까운 폴더의 규칙을 따른다.

| 폴더 | 언어 | 검증 명령 |
| --- | --- | --- |
| gr | java-gradle | gradle test |
| mvn | java-maven | mvn -q test |
| nx | nexacro | (없음) |
| php | php | vendor/bin/phpunit |
| py | python | pytest |
| site | html | (없음) |
| srv | node | npm test |
| web | node, react | npm test |
