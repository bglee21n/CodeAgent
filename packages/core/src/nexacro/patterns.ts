/**
 * 넥사크로 패턴 템플릿(4단계 M29, PRD 8장): 자주 쓰는 코드(Dataset 처리·트랜잭션 호출 등).
 * 내장 패턴은 공개 문법만 쓴 최소 예시다. 사용자 패턴은 <설정 폴더>\nexacro-patterns\<이름>.md —
 * 같은 이름이면 내장을 대신하고, 새 이름이면 더해진다(AGENTS.md 템플릿과 같은 방식, 설정 화면에서 편집).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface NexacroPattern {
  name: string;
  title: string;
  body: string;
}

export const PATTERN_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

export const BUILTIN_PATTERNS: readonly NexacroPattern[] = [
  {
    name: "transaction",
    title: "서버 호출(transaction)과 콜백",
    body: `# 서버 호출(transaction)과 콜백

\`\`\`javascript
// 조회: 입력 Dataset 은 "서버쪽이름=화면Dataset", 출력은 "화면Dataset=서버쪽이름"
this.fn_search = function()
{
	var svcId    = "search";
	var url      = "svc::emp/list.do";      // 서비스 접두어::경로 — 프로젝트의 TypeDefinition 을 따른다
	var inDs     = "";
	var outDs    = "ds_emp=ds_emp";
	var args     = "";
	this.transaction(svcId, url, inDs, outDs, args, "fn_callback");
};

// 콜백: 서비스 id 로 나눠 처리한다. errorCode 가 0 보다 작으면 실패
this.fn_callback = function(svcId, errorCode, errorMsg)
{
	if (errorCode < 0) {
		this.alert(errorMsg);
		return;
	}
	if (svcId == "search") {
		// 조회 뒤 처리
	}
};
\`\`\`
`,
  },
  {
    name: "dataset-loop",
    title: "Dataset 행 돌기·값 읽고 쓰기",
    body: `# Dataset 행 돌기·값 읽고 쓰기

\`\`\`javascript
var ds = this.ds_emp;
for (var i = 0; i < ds.getRowCount(); i++) {
	var name = ds.getColumn(i, "EMP_NAME");
	ds.setColumn(i, "CHECK_YN", name == "" ? "N" : "Y");
}
\`\`\`

- 여러 행을 바꿀 때는 \`ds.set_enableevent(false)\` 로 이벤트를 끄고 끝난 뒤 \`true\` 로 되돌린다.
`,
  },
  {
    name: "dataset-add-row",
    title: "Dataset 행 추가·삭제",
    body: `# Dataset 행 추가·삭제

\`\`\`javascript
// 추가: 새 행 번호를 받아 값을 채운다
var row = this.ds_emp.addRow();
this.ds_emp.setColumn(row, "EMP_NO", "");
this.ds_emp.set_rowposition(row);

// 삭제: 현재 행
this.ds_emp.deleteRow(this.ds_emp.rowposition);
\`\`\`
`,
  },
  {
    name: "dataset-filter",
    title: "Dataset 거르기·찾기",
    body: `# Dataset 거르기·찾기

\`\`\`javascript
// 거르기(식은 문자열). 풀 때는 빈 글
this.ds_emp.filter("DEPT_CD == '" + deptCd + "'");
this.ds_emp.filter("");

// 찾기: 첫 행 번호, 없으면 -1
var row = this.ds_emp.findRow("EMP_NO", empNo);
\`\`\`
`,
  },
  {
    name: "grid-bind",
    title: "Grid 를 Dataset 에 바인딩(xfdl)",
    body: `# Grid 를 Dataset 에 바인딩(xfdl)

\`\`\`xml
<Grid id="grd_emp" taborder="0" binddataset="ds_emp" left="20" top="100" width="600" height="300">
  <Formats>
    <Format id="default">
      <Columns>
        <Column size="120"/>
        <Column size="200"/>
      </Columns>
      <Rows>
        <Row size="28" band="head"/>
        <Row size="28"/>
      </Rows>
      <Band id="head">
        <Cell text="사번"/>
        <Cell col="1" text="이름"/>
      </Band>
      <Band id="body">
        <Cell text="bind:EMP_NO"/>
        <Cell col="1" text="bind:EMP_NAME"/>
      </Band>
    </Format>
  </Formats>
</Grid>
\`\`\`

- \`bind:\` 뒤 열 이름은 \`binddataset\` 의 \`ColumnInfo\` 에 있어야 한다(nexacro_lint 가 확인한다).
- 열을 더하면 \`Columns\` 의 \`Column\`, head·body \`Band\` 의 \`Cell\`(\`col\` 번호)을 함께 더한다.
`,
  },
];

export function patternsDir(configDir: string): string {
  return path.join(configDir, "nexacro-patterns");
}

function titleOf(text: string, fallback: string): string {
  const h = /^#\s+(.+)$/m.exec(text);
  return h?.[1]?.trim() ?? fallback;
}

function userFiles(dir: string | undefined): Map<string, string> {
  const out = new Map<string, string>();
  if (dir === undefined || !existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    if (!entry.toLowerCase().endsWith(".md")) continue;
    const name = entry.slice(0, -3);
    if (PATTERN_NAME.test(name)) out.set(name, path.join(dir, entry));
  }
  return out;
}

export interface PatternInfo {
  name: string;
  title: string;
  source: "builtin" | "user";
  /** 사용자 파일(있으면) */
  file?: string;
}

export function listPatterns(dir: string | undefined): PatternInfo[] {
  const user = userFiles(dir);
  const out: PatternInfo[] = BUILTIN_PATTERNS.map((p) => {
    const file = user.get(p.name);
    return file === undefined ? { name: p.name, title: p.title, source: "builtin" } : { name: p.name, title: titleOf(readFileSync(file, "utf8"), p.title), source: "user", file };
  });
  for (const [name, file] of [...user].sort(([a], [b]) => a.localeCompare(b))) {
    if (!BUILTIN_PATTERNS.some((p) => p.name === name)) out.push({ name, title: titleOf(readFileSync(file, "utf8"), name), source: "user", file });
  }
  return out;
}

export function readPattern(name: string, dir: string | undefined): string | undefined {
  if (!PATTERN_NAME.test(name)) return undefined;
  const file = userFiles(dir).get(name);
  if (file !== undefined) return readFileSync(file, "utf8");
  return BUILTIN_PATTERNS.find((p) => p.name === name)?.body;
}

/** 사용자 패턴 파일을 준비한다(없으면 내장 내용으로 만든다, 새 이름이면 빈 틀) */
export function preparePattern(name: string, dir: string): { file: string; created: boolean } {
  if (!PATTERN_NAME.test(name)) throw new Error(`패턴 이름은 소문자·숫자·- 만 씁니다: ${name}`);
  const file = path.join(dir, `${name}.md`);
  if (existsSync(file)) return { file, created: false };
  mkdirSync(dir, { recursive: true });
  const builtin = BUILTIN_PATTERNS.find((p) => p.name === name);
  writeFileSync(file, builtin?.body ?? `# ${name}\n\n\`\`\`javascript\n\n\`\`\`\n`, "utf8");
  return { file, created: true };
}
