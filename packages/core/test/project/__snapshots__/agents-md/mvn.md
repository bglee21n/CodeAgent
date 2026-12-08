# mvn 작업 규칙

> `codeagent init` 이 만든 초안이다. 팀 규칙에 맞게 고쳐 쓴다. AGENTS.md 는 보호 파일이라 에이전트가 고치려면 승인을 받는다.

- 폴더: mvn
- 언어: java-maven

## 빌드·테스트·린트

- `mvn -q test`
- `mvn package`
- `mvn checkstyle:check` — `maven-checkstyle-plugin`
- `mvn jacoco:report` — `jacoco-maven-plugin`
- 플러그인: maven-surefire-plugin, maven-checkstyle-plugin, jacoco-maven-plugin

## 코딩 규칙

- (팀의 코딩 규칙을 적는다)

## 수정 금지

- `pom.xml` — 빌드·테스트 설정(에이전트 보호 파일)
- `target/**` — 생성물

## 금지 명령

- 원격 반영(`git push`, `svn commit`) — 사용자가 직접 한다
- `mvn deploy` — 저장소 배포

## 참조 문서

- (없음)
