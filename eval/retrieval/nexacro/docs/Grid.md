# Grid

Dataset 을 표로 보여 주고 편집하는 컴포넌트.

## 속성

- `binddataset` — 바인딩할 Dataset id.
- `autofittype` — 열 폭을 그리드 폭에 맞추는 방식(none·col).
- `autoenter` — 셀에 들어가면 바로 편집 상태(select·key).
- `selecttype` — 선택 단위(row·area·multirow·cell).
- `cellsizingtype` — 사용자가 열 폭을 바꿀 수 있는지(col·row·both·none).
- `nodatatext` — 행이 없을 때 보여 줄 글.
- `readonly` — 편집 막기.

## Formats

그리드 모양은 `Formats` 안의 `Format`(id="default")에 적는다. `Columns` 에 `Column size`, `Rows` 에 head·body `Row`, `Band id="head"`·`Band id="body"` 에 `Cell` 을 둔다.

### Cell 바인딩

body 셀의 `text="bind:열이름"` 이 Dataset 열을 보여 준다. `col` 은 열 번호(0부터). 셀 `edittype` 을 normal·combo·date·checkbox 로 주면 셀에서 편집한다. `displaytype` 은 보여 주는 모양(number·date·checkboxcontrol·combocontrol).

### 열 추가

열을 더할 때는 `Columns` 에 `Column` 하나, head Band 에 제목 `Cell`, body Band 에 `bind:` 셀을 같은 `col` 번호로 더한다.

## 메서드

### setCellProperty

셀 속성을 스크립트에서 바꾼다. `setCellProperty("body", nCellIdx, "edittype", "none")`.

### getCellProperty

셀 속성 읽기.

### setFormatColProperty

열 폭 같은 Format 열 속성을 바꾼다. `setFormatColProperty(nCol, "size", 120)`.

### getCellPos

현재 셀 번호.

### exportExcel

그리드를 엑셀로 내보낸다. 실제로는 ExcelExportObject 를 많이 쓴다.

## 이벤트

### oncellclick

셀을 누르면. 이벤트 객체 `e.row`·`e.cell`·`e.col` 로 위치를 안다.

### oncelldblclick

셀을 두 번 누르면. 상세 화면 열기에 자주 쓴다.

### onheadclick

머리 셀을 누르면. 정렬(keystring)을 바꾸는 데 쓴다.
