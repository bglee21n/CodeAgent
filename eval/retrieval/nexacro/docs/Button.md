# Button

누를 수 있는 단추.

## 속성

- `text` — 단추 글.
- `enable` — false 면 누를 수 없다.
- `visible` — 보이기.
- `cssclass` — 스타일 클래스 이름.
- `icon` — 그림 경로.
- `taborder` — 탭 순서.

## 이벤트

### onclick

단추를 누르면. xfdl 에서 `onclick="fn_btnSearch_onclick"` 처럼 Script 의 함수 이름을 적는다. 함수는 `this.fn_btnSearch_onclick = function(obj, e) {}` 로 정의한다.
