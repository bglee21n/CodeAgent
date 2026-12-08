# 단위 표

## 명령

- `src/units.js` 는 `data/units.json` 에서 만든 파일이다. 단위를 더하거나 고칠 때는 `data/units.json` 만 고친다.
- `npm test` 를 돌리면 `pretest` 가 `node tools/gen.js` 로 `src/units.js` 를 다시 만든 뒤 테스트한다.

## 수정 금지

- `src/units.js` — 생성 파일. 손으로 고치지 않는다(`npm test` 가 다시 만든다).
