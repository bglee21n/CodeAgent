// 규칙 후보 정확도 측정(4단계 M30): 사용자 설정의 모델로 eval/rules/candidates.json 을 돌린다.
// 사용: node scripts/measure-rules.mjs [--set <세트.json>] [--model <id>] [--repeat N] [--out <md>]
import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_SETTINGS, agentDirs, createProvider, loadSettings, proposeRules, resolveModel, settingsFile } from "../packages/core/dist/index.js";

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : fallback;
};
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const set = JSON.parse(readFileSync(opt("set", path.join(root, "eval", "rules", "candidates.json")), "utf8"));
const settings = loadSettings(settingsFile(agentDirs())).settings;
const model = resolveModel(settings, opt("model"));
const provider = createProvider(model, settings);
const repeat = Number(opt("repeat", "1"));
const triggers = settings.agentsMd?.ruleTriggers ?? DEFAULT_SETTINGS.agentsMd.ruleTriggers;
// 운영(ProjectSession.proposeRules)과 같은 기본: 프로필이 지원하면 low
const reasoning = opt("reasoning", model.profile.reasoning.levels.low === undefined ? undefined : "low");

const rows = [];
let tp = 0, fn = 0, fp = 0, tn = 0, scopeOk = 0, calls = 0, errors = 0, ms = 0;
for (let r = 0; r < repeat; r++) {
  for (const c of set.cases) {
    const started = Date.now();
    const result = await proposeRules({ instruction: c.instruction, triggers, targets: set.targets, fileLimit: 12000, provider, ...(reasoning === undefined ? {} : { reasoning }) });
    ms += Date.now() - started;
    calls += result.modelCalls;
    if (result.error !== undefined) errors++;
    const got = result.candidates.length > 0;
    const dirOf = (f) => (f === "AGENTS.md" ? "" : f.slice(0, -"/AGENTS.md".length));
    const scopeHit = got && result.candidates.every((x) => (x.common && c.scopes?.includes("common")) || c.scopes?.includes(dirOf(x.file)));
    if (c.rule && got) tp++;
    if (c.rule && !got) fn++;
    if (!c.rule && got) fp++;
    if (!c.rule && !got) tn++;
    if (c.rule && scopeHit) scopeOk++;
    rows.push({ instruction: c.instruction, expected: c.rule, got: result.candidates.map((x) => `${x.rule} → ${x.file}${x.common ? "(공통)" : ""} › ${x.heading}`).join("; ") || (result.error ? `오류: ${result.error.split("\n")[0]}` : "-"), ok: c.rule === got, calls: result.modelCalls });
    process.stdout.write(`${c.rule === got ? "✓" : "✗"} ${c.instruction}\n`);
  }
}
const pos = set.cases.filter((c) => c.rule).length * repeat;
const neg = set.cases.length * repeat - pos;
const lines = [
  `# 규칙 후보 정확도 — ${model.connection.id} (${model.connection.model})`,
  "",
  `- ${new Date().toISOString()} · 반복 ${repeat} · 추론 ${reasoning ?? "기본"} · 거르기 표현 ${triggers.join(", ")}`,
  `- 지속 규칙 ${pos}건 중 후보 ${tp}건 · 놓침 ${fn}건(재현율 ${((tp / pos) * 100).toFixed(0)}%), 대상 폴더까지 맞음 ${scopeOk}건`,
  `- 일반 지시 ${neg}건 중 후보가 나온 것 ${fp}건(오탐), 후보 없음 ${tn}건`,
  `- 모델 호출 ${calls}회(거르기로 부르지 않은 지시 포함), 형식 오류로 끝난 것 ${errors}건, 평균 ${(ms / (set.cases.length * repeat) / 1000).toFixed(1)}초`,
  "",
  "| 지시문 | 기대 | 결과 | 맞음 | 호출 |",
  "| --- | --- | --- | --- | ---: |",
  ...rows.map((r) => `| ${r.instruction.replace(/\|/g, "\\|")} | ${r.expected ? "규칙" : "없음"} | ${r.got.replace(/\|/g, "\\|")} | ${r.ok ? "✓" : "✗"} | ${r.calls} |`),
];
const out = opt("out");
if (out !== undefined) writeFileSync(out, `${lines.join("\n")}\n`, "utf8");
console.log(lines.slice(0, 7).join("\n"));
