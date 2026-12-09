# Form

화면 하나(xfdl). Script 의 `this` 가 Form 이다.

## 메서드

### transaction

서버 서비스를 부른다. `this.transaction(svcId, url, inDatasets, outDatasets, args, callback)`.
입력 Dataset 은 "서버쪽이름=화면Dataset", 출력은 "화면Dataset=서버쪽이름" 문자열로 적는다. url 앞의 `svc::` 같은 접두어는 TypeDefinition 의 서비스 정의를 따른다.
콜백 함수는 `(svcId, errorCode, errorMsg)` 를 받는다. errorCode 가 0 보다 작으면 실패.

### alert

알림 창. `this.alert("저장했습니다")`.

### confirm

확인 창. 예면 true. `if (!this.confirm("삭제할까요?")) return;`

### setTimer

타이머 시작. `this.setTimer(nTimerID, nElapse)` — 시간이 되면 ontimer 이벤트.

### killTimer

타이머 멈춤.

### close

화면 닫기. 팝업이면 돌려줄 값을 줄 수 있다. `this.close("OK")`.

### reload

화면을 다시 읽는다.

### lookup

상위 Form·Application 에서 이름으로 객체를 찾는다.

## 이벤트

### onload

화면이 열린 뒤. 처음 조회·콤보 목록 채우기를 여기서 한다.

### onbeforeclose

닫기 전. 바뀐 데이터가 있으면 확인을 묻는다.

### ontimer

setTimer 의 시간이 되면.
