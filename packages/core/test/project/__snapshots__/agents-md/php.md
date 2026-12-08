# php 작업 규칙

> `codeagent init` 이 만든 초안이다. 팀 규칙에 맞게 고쳐 쓴다. AGENTS.md 는 보호 파일이라 에이전트가 고치려면 승인을 받는다.

- 폴더: php
- 언어: php

## 빌드·테스트·린트

- `composer test` — `phpunit`
- `composer run cs` — `phpcs && phpstan`
- `vendor/bin/phpunit` — `phpunit.xml`

## 코딩 규칙

- (팀의 코딩 규칙을 적는다)

## 수정 금지

- `composer.json` — 빌드·테스트 설정(에이전트 보호 파일)
- `phpunit.xml` — 빌드·테스트 설정(에이전트 보호 파일)
- `vendor/**` — 생성물

## 금지 명령

- 원격 반영(`git push`, `svn commit`) — 사용자가 직접 한다
- `composer update` — composer.lock 을 바꾼다(의존성 변경은 사용자가 한다)

## 참조 문서

- (없음)
