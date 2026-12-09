# Dataset

화면에서 쓰는 표 형태의 데이터. 열 정보(ColumnInfo)와 행(Rows)으로 이루어진다. Grid·Combo 같은 컴포넌트가 바인딩해서 값을 보여 준다.

## 속성

- `rowposition` — 현재 행 번호. 바인딩된 컴포넌트가 이 행을 가리킨다.
- `enableevent` — false 면 값이 바뀌어도 이벤트를 보내지 않는다. 여러 행을 한꺼번에 바꿀 때 끈다.
- `keystring` — 정렬·그룹 조건 문자열. 예: "S:+EMP_NAME".
- `filterstr` — 거르기 식.
- `useclientlayout` — 서버 응답의 열 정보 대신 화면에 선언한 열 정보를 쓴다.

## 메서드

### addColumn

열을 더한다. `addColumn(strColID, strType, nSize)` — 열 이름, 자료형(STRING·INT·DECIMAL·DATE 등), 크기. 더한 열의 번호를 돌려준다.

### addRow

빈 행을 끝에 더하고 새 행 번호를 돌려준다. 행 추가 뒤 `set_rowposition` 으로 새 행을 가리키게 한다.

### insertRow

지정한 위치에 빈 행을 끼워 넣는다. `insertRow(nRow)`.

### deleteRow

행 하나를 지운다. `deleteRow(nRow)`. 지운 행은 저장할 때 삭제 행으로 서버에 간다.

### deleteAll

모든 행을 지운다.

### clearData

행을 모두 버린다. 열 정보는 남는다. 삭제 행으로 남기지 않는다.

### getRowCount

행 수를 돌려준다. 거르기(filter) 중이면 보이는 행만 센다.

### getColumn

값 읽기. `getColumn(nRow, strColID)` — 행 번호와 열 이름.

### setColumn

값 쓰기. `setColumn(nRow, strColID, varVal)`. 값이 바뀌면 `oncolumnchanged` 이벤트가 난다.

### filter

식으로 행을 거른다. `filter("DEPT_CD == '10'")`. 빈 글을 주면 거르기를 푼다.

### findRow

열 값이 같은 첫 행 번호. 없으면 -1. `findRow(strColID, varVal)`.

### findRowExpr

식이 참인 첫 행 번호. `findRowExpr("SAL > 3000")`.

### getRowType

행 상태: 일반·추가·수정·삭제. 저장할 대상을 고를 때 쓴다.

### copyData

다른 Dataset 의 열·행을 그대로 복사한다. `copyData(objDataset)`.

### getSum

열 합계. `getSum("SAL")`. 범위를 줄 수도 있다.

## 이벤트

### oncolumnchanged

열 값이 바뀐 뒤. 바뀐 행·열·이전 값·새 값을 받는다.

### onrowposchanged

현재 행(rowposition)이 바뀐 뒤.

### canrowposchange

현재 행이 바뀌기 전. false 를 돌려주면 막는다.
