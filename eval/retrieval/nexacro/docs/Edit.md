# Edit

한 줄 입력칸.

## 속성

- `value` — 입력 값.
- `readonly` — 읽기 전용.
- `maxlength` — 입력 길이 상한.
- `password` — true 면 글자를 가린다.
- `inputtype` — 받을 글자 종류(number·english·digit 등).
- `displaynulltext` — 값이 없을 때 흐리게 보이는 안내 글.
- `imemode` — 입력기 모드(hangul·alpha).

## 이벤트

### onchanged

값이 바뀌고 포커스가 나가면.

### onkeyup

키를 놓으면. `e.keycode == 13` 이면 Enter — 입력 뒤 바로 조회할 때 쓴다.
