# Combo

목록에서 하나를 고르는 컴포넌트.

## 속성

- `innerdataset` — 목록 항목을 담은 Dataset id.
- `codecolumn` — 고른 값(코드)으로 쓸 열.
- `datacolumn` — 화면에 보일 글 열.
- `value` — 고른 코드 값.
- `index` — 고른 항목 번호.
- `type` — dropdown·search·filter 등.
- `displayrowcount` — 펼쳤을 때 보일 행 수.

## 이벤트

### onitemchanged

고른 항목이 바뀌면. `e.postvalue` 가 새 값, `e.prevalue` 가 이전 값.

### canitemchange

바뀌기 전. false 를 돌려주면 막는다.
