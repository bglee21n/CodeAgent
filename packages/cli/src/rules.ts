/**
 * 작업 뒤 AGENTS.md 규칙 후보(4단계 M30) — CLI. 작업 요약 뒤 후보마다 diff 승인(y/n)으로 반영한다.
 * 비대화 실행(표준 입력이 터미널이 아님)에서는 후보를 만들지 않는다(모델 호출 수·결과가 바뀌지 않게).
 */
import { autoApplicable, type PreparedTask, type ProjectSession } from "@codeagent/core";
import type { LineAsker } from "./approval.js";
import type { CliIo } from "./io.js";

export async function offerRules(session: ProjectSession, task: PreparedTask, io: CliIo, asker: LineAsker): Promise<void> {
  let proposed;
  try {
    proposed = await session.proposeRules(task, io.signal);
  } catch (error) {
    io.out(`규칙 후보를 만들지 못했습니다: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  if (proposed.modelCalls === 0) return;
  if (proposed.error !== undefined) io.out(`규칙 후보: 모델 출력이 형식에 맞지 않아 건너뜁니다(${proposed.error.split("\n")[0] ?? ""})`);
  if (proposed.candidates.length === 0) return;
  const auto = session.effective.settings.agentsMd.autoApplyAdditions;
  io.out("");
  io.out(`AGENTS.md 규칙 후보 ${proposed.candidates.length}개 — 지시문에서 앞으로도 지킬 규칙으로 보이는 문장입니다.`);
  for (const [i, c] of proposed.candidates.entries()) {
    io.out(`[${i + 1}] ${c.rule}`);
    io.out(`    원문: ${c.sentence}`);
    io.out(`    대상: ${c.file} › ${c.heading}${c.newHeading ? " (새 절)" : ""}${c.newFile ? " (새 파일)" : ""}`);
    if (c.conflict !== undefined) io.out(`    충돌: 기존 규칙 "${c.conflict}"`);
    if (c.overLimit === true) io.out("    알림: 더하면 AGENTS.md 상한을 넘습니다 — 반영 뒤 규칙을 합치거나 줄이세요");
    let toRoot = false;
    if (c.common && c.file !== "AGENTS.md") {
      const a = (await asker.question("    공통 규칙으로 보입니다. 루트 AGENTS.md 에 넣을까요? [y/N] ", { signal: io.signal ?? new AbortController().signal })).trim().toLowerCase();
      toRoot = a === "y" || a === "yes" || a === "예" || a === "ㅇ";
    }
    const autoThis = auto && autoApplicable(c) && !toRoot;
    // 반영 여부는 diff 승인 질문 하나로 묻는다(보호 파일이라 늘 묻는다). 자동 반영이면 묻지 않고 diff 를 보인다
    const r = await session.applyRule(c, { toRoot, auto: autoThis, ...(io.signal === undefined ? {} : { signal: io.signal }) });
    if (r.status === "applied") {
      if (autoThis && r.diff !== undefined) for (const line of r.diff.split("\n")) io.out(`    ${line}`);
      io.out(`    → 반영: ${r.file}${r.checkpoint === undefined ? "" : ` (되돌리기: codeagent checkpoint restore ${r.checkpoint.slice(0, 8)})`}`);
    } else if (r.status === "duplicate") io.out(`    → 이미 있는 규칙: ${r.file}`);
    else if (r.status === "rejected") io.out("    → 반영하지 않았습니다");
    else io.out(`    → 반영 실패: ${r.message ?? r.file}`);
  }
}
