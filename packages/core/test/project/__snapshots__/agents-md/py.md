# py 작업 규칙

> `codeagent init` 이 만든 초안이다. 팀 규칙에 맞게 고쳐 쓴다. AGENTS.md 는 보호 파일이라 에이전트가 고치려면 승인을 받는다.

- 폴더: py
- 언어: python

## 빌드·테스트·린트

- `pytest` — `pyproject.toml [tool.pytest.ini_options]`
- `ruff check .` — `pyproject.toml [tool.ruff]`
- `mypy .` — `pyproject.toml [tool.mypy]`

## 코딩 규칙

- (팀의 코딩 규칙을 적는다)

## 수정 금지

- `conftest.py` — 빌드·테스트 설정(에이전트 보호 파일)
- `pyproject.toml` — 빌드·테스트 설정(에이전트 보호 파일)

## 금지 명령

- 원격 반영(`git push`, `svn commit`) — 사용자가 직접 한다
- `twine upload` — 패키지 배포

## 참조 문서

- `docs/`
