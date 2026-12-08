# gr 작업 규칙

> `codeagent init` 이 만든 초안이다. 팀 규칙에 맞게 고쳐 쓴다. AGENTS.md 는 보호 파일이라 에이전트가 고치려면 승인을 받는다.

- 폴더: gr
- 언어: java-gradle

## 빌드·테스트·린트

- `.\gradlew.bat test`
- `.\gradlew.bat build`
- `.\gradlew.bat checkstyleMain` — `플러그인 checkstyle`
- `.\gradlew.bat spotlessCheck` — `플러그인 com.diffplug.spotless`
- `.\gradlew.bat integrationTest` — `build.gradle 의 태스크`
- `.\gradlew.bat hello` — `build.gradle 의 태스크`
- 플러그인: java, checkstyle, com.diffplug.spotless

## 코딩 규칙

- (팀의 코딩 규칙을 적는다)

## 수정 금지

- `build.gradle` — 빌드·테스트 설정(에이전트 보호 파일)
- `gradlew.bat` — 빌드·테스트 설정(에이전트 보호 파일)

## 금지 명령

- 원격 반영(`git push`, `svn commit`) — 사용자가 직접 한다
- `gradle publish` — 저장소 배포

## 참조 문서

- (없음)
