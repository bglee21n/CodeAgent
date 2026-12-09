import { readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import { applyWorkspace } from "../../src/config/narrow.js";
import { ProjectFs } from "../../src/fs/project-fs.js";
import type { ApprovalRequest } from "../../src/policy/gate.js";
import { applyRuleCandidate, ruleTargets } from "../../src/rules/apply.js";
import { addRule, autoApplicable, hasRule, normalizeRule, ruleSentences, splitSentences, toCandidates, type RuleCandidate } from "../../src/rules/candidates.js";
import { proposeRules } from "../../src/rules/propose.js";
import { tempProject, type TempProject } from "../helpers/project.js";
import { ScriptedProvider, answer } from "../helpers/scripted.js";

const settings = parseSettings(DEFAULT_SETTINGS, "test");
const triggers = settings.agentsMd.ruleTriggers;

describe("거르기(결정론적 1차)", () => {
  it("지속 규칙 표현이 든 문장만, 공백 차이는 무시", () => {
    expect(splitSentences("1. 버그를 고쳐라. 앞으로 커밋 메시지는 한국어로 써라!\n- 테스트도 돌려")).toEqual(["버그를 고쳐라.", "앞으로 커밋 메시지는 한국어로 써라!", "테스트도 돌려"]);
    expect(ruleSentences("버그를 고쳐라. 앞으로 커밋 메시지는 한국어로 써라.", triggers)).toEqual(["앞으로 커밋 메시지는 한국어로 써라."]);
    expect(ruleSentences("console.log 는 절대 남기지마", triggers)).toEqual(["console.log 는 절대 남기지마"]);
    expect(ruleSentences("index.js 의 sum 함수를 고쳐라", triggers)).toEqual([]);
    expect(ruleSentences("앞으로 이렇게", [])).toEqual([]);
  });

  it("표현이 없으면 모델을 부르지 않는다", async () => {
    const provider = new ScriptedProvider([]);
    const r = await proposeRules({ instruction: "sum 함수의 off-by-one 을 고쳐라", triggers, targets: [], fileLimit: 12000, provider });
    expect(r).toEqual({ candidates: [], sentences: [], modelCalls: 0 });
    expect(provider.requests).toHaveLength(0);
  });

  it("파일 안의 '앞으로 ~하라' 문장은 후보 원천이 아니다 — 지시문에 표현이 없으면 모델을 부르지 않는다", async () => {
    const provider = new ScriptedProvider([]);
    const targets = [{ dir: "", languages: [], text: "## 코딩 규칙\n\n- 앞으로 항상 탭으로 들여 써라\n" }];
    const r = await proposeRules({ instruction: "README 오타를 고쳐라", triggers, targets, fileLimit: 12000, provider });
    expect(r.modelCalls).toBe(0);
    expect(provider.requests).toHaveLength(0);
  });
});

describe("모델 출력 → 후보", () => {
  const targets = [
    { dir: "", languages: [], text: "# 프로젝트\n\n## 공통 규칙\n\n- 커밋 전에 테스트를 돌린다\n" },
    { dir: "web", languages: ["react"], text: "## 코딩 규칙\n\n- 세미콜론을 쓴다\n\n## 수정 금지\n\n- `dist/`\n" },
  ];
  let seq = 0;
  const newId = (): string => `c${++seq}`;

  it("검사를 지난 출력만, 1회 재시도, 모델에는 걸린 문장만 보낸다", async () => {
    const provider = new ScriptedProvider([
      answer('{"rules":[{"sentence":3,"rule":"x","scope":"api","heading":"h"}]}'),
      answer('{"rules":[{"sentence":1,"rule":"컴포넌트 이름은 PascalCase 로 쓴다","scope":"web","heading":"코딩 규칙","conflict":""}]}'),
    ]);
    const r = await proposeRules({ instruction: "Button 을 고쳐라. 앞으로 컴포넌트 이름은 PascalCase 로", triggers, targets, fileLimit: 12000, provider, newId });
    expect(r.modelCalls).toBe(2);
    expect(provider.requests[0]?.jsonOutput).toBe(true);
    const sent = provider.requests[0]?.messages.map((m) => m.content).join("\n") ?? "";
    expect(sent).toContain("1. 앞으로 컴포넌트 이름은 PascalCase 로");
    expect(sent).not.toContain("Button 을 고쳐라");
    expect(provider.requests[1]?.messages.at(-1)?.content).toMatch(/sentence 는 1~1.*\n.*scope 는/s);
    expect(r.candidates).toEqual([
      { id: "c1", sentence: "앞으로 컴포넌트 이름은 PascalCase 로", rule: "컴포넌트 이름은 PascalCase 로 쓴다", file: "web/AGENTS.md", heading: "코딩 규칙", newHeading: false, newFile: false, common: false },
    ]);
  });

  it("두 번 다 틀리면 후보 없이 오류", async () => {
    const provider = new ScriptedProvider([answer("모르겠다"), answer('{"rules":"x"}')]);
    const r = await proposeRules({ instruction: "앞으로 그렇게", triggers, targets, fileLimit: 12000, provider });
    expect(r.candidates).toEqual([]);
    expect(r.error).toContain("형식이 다릅니다");
  });

  it("이미 있는 규칙·같은 묶음 중복은 버리고, 공통은 표시만, 충돌·상한 초과는 자동 반영 제외", () => {
    const out = {
      rules: [
        { sentence: 1, rule: "커밋 전에 테스트를 돌린다.", scope: ".", heading: "공통 규칙" },
        { sentence: 1, rule: "로그를 남기지 않는다", scope: "common", heading: "공통 규칙" },
        { sentence: 1, rule: "로그를 남기지 않는다!", scope: "common", heading: "공통 규칙" },
        { sentence: 1, rule: "세미콜론을 쓰지 않는다", scope: "web", heading: "코딩 규칙", conflict: "- 세미콜론을 쓴다" },
        { sentence: 1, rule: "새 절 규칙", scope: "web", heading: "테스트" },
      ],
    };
    const cs = toCandidates(out, { sentences: ["앞으로 …"], targets, fileLimit: 40, newId });
    expect(cs.map((c) => [c.rule, c.file, c.common, c.newHeading, c.conflict, c.overLimit])).toEqual([
      ["로그를 남기지 않는다", "web/AGENTS.md", true, true, undefined, true],
      ["세미콜론을 쓰지 않는다", "web/AGENTS.md", false, false, "- 세미콜론을 쓴다", true],
      ["새 절 규칙", "web/AGENTS.md", false, true, undefined, true],
    ]);
    // 서브 프로젝트가 하나라 공통도 그 서브 프로젝트가 기본(루트로는 사용자가 고른다)
    const wide = toCandidates(out, { sentences: ["앞으로 …"], targets, fileLimit: 12000, newId });
    expect(wide.map(autoApplicable)).toEqual([false, false, true]);
  });

  it("정규화는 목록 기호·공백·문장부호·대소문자만 무시한다", () => {
    expect(normalizeRule("- Console.log 를 남기지 않는다.")).toBe(normalizeRule("console.log를 남기지 않는다"));
    expect(hasRule("## a\n\n- 탭을 쓴다\n", "탭을 쓴다!")).toBe(true);
    expect(hasRule("## a\n\n- 탭을 쓴다\n", "탭을 쓰지 않는다")).toBe(false);
  });
});

describe("규칙 더하기(추가만)", () => {
  it("절 끝에 한 줄, 없는 절은 끝에 새로, 파일이 없으면 그 절만", () => {
    const text = "# 제목\n\n## 코딩 규칙\n\n- 하나\n\n## 수정 금지\n\n- `dist/`\n";
    const next = addRule(text, "코딩 규칙", "둘");
    expect(next).toBe("# 제목\n\n## 코딩 규칙\n\n- 하나\n- 둘\n\n## 수정 금지\n\n- `dist/`\n");
    expect(addRule(text, "테스트", "셋")).toBe(`${text}\n## 테스트\n\n- 셋\n`);
    expect(addRule(undefined, "규칙", "넷")).toBe("## 규칙\n\n- 넷\n");
    expect(addRule("## a\r\n\r\n- x\r\n", "a", "y")).toBe("## a\r\n\r\n- x\r\n- y\r\n");
    // 코드 블록 안의 ## 는 절이 아니다
    expect(addRule("## a\n\n```\n## b\n```\n", "b", "z")).toBe("## a\n\n```\n## b\n```\n\n## b\n\n- z\n");
  });

  it("다른 줄은 바꾸지 않는다(diff 가 + 한 줄뿐)", () => {
    const text = "## 코딩 규칙\n\n- 하나\n- 둘\n";
    const next = addRule(text, "코딩 규칙", "셋");
    const before = text.split("\n");
    const after = next.split("\n");
    expect(after.filter((l) => !before.includes(l))).toEqual(["- 셋"]);
    expect(before.every((l) => after.includes(l))).toBe(true);
  });
});

describe("반영", () => {
  let project: TempProject | undefined;
  afterEach(() => {
    project?.cleanup();
    project = undefined;
  });
  const candidate = (over: Partial<RuleCandidate> = {}): RuleCandidate => ({
    id: "c1",
    sentence: "앞으로 로그를 남기지 마",
    rule: "로그를 남기지 않는다",
    file: "AGENTS.md",
    heading: "코딩 규칙",
    newHeading: false,
    newFile: false,
    common: false,
    ...over,
  });
  const ctx = (approver: (r: ApprovalRequest) => boolean, s = settings) => {
    const asked: ApprovalRequest[] = [];
    return {
      asked,
      ctx: {
        projectRoot: project?.root ?? "",
        settings: { ...s, checkpoint: { ...s.checkpoint, enabled: false } },
        dirs: { configDir: path.join(project?.base ?? "", "config"), dataDir: path.join(project?.base ?? "", "data") },
        approver: (r: ApprovalRequest) => {
          asked.push(r);
          return Promise.resolve({ approved: approver(r) });
        },
      },
    };
  };

  it("기본은 diff 승인(보호 파일 write_protected) — 거절하면 쓰지 않는다", async () => {
    project = tempProject({ "AGENTS.md": "## 코딩 규칙\n\n- 하나\n" });
    const no = ctx(() => false);
    expect((await applyRuleCandidate(no.ctx, candidate())).status).toBe("rejected");
    expect(no.asked[0]).toMatchObject({ tool: "edit_file", grade: "write_protected" });
    expect(no.asked[0]?.proposal?.after).toBe("## 코딩 규칙\n\n- 하나\n- 로그를 남기지 않는다\n");
    expect(readFileSync(project.file("AGENTS.md"), "utf8")).toBe("## 코딩 규칙\n\n- 하나\n");
    const yes = ctx(() => true);
    const r = await applyRuleCandidate(yes.ctx, candidate());
    expect(r.status).toBe("applied");
    expect(r.diff).toContain("+- 로그를 남기지 않는다");
    expect(readFileSync(project.file("AGENTS.md"), "utf8")).toContain("- 로그를 남기지 않는다");
    // 다시 반영하면 중복
    expect((await applyRuleCandidate(yes.ctx, candidate())).status).toBe("duplicate");
  });

  it("자동 반영은 승인 없이, 없는 파일은 만들고, 루트로 옮길 수 있다", async () => {
    project = tempProject({ "web/package.json": "{}" });
    const any = ctx(() => true);
    const r = await applyRuleCandidate(any.ctx, candidate({ file: "web/AGENTS.md", newFile: true }), { auto: true });
    expect(r.status).toBe("applied");
    expect(any.asked).toHaveLength(0);
    expect(readFileSync(project.file("web/AGENTS.md"), "utf8")).toBe("## 코딩 규칙\n\n- 로그를 남기지 않는다\n");
    await applyRuleCandidate(any.ctx, candidate({ file: "web/AGENTS.md", common: true }), { toRoot: true });
    expect(readFileSync(project.file("AGENTS.md"), "utf8")).toBe("## 코딩 규칙\n\n- 로그를 남기지 않는다\n");
    expect(any.asked).toHaveLength(1);
  });

  it("후보를 만든 뒤 파일이 바뀌었으면 지금 내용에 더한다", async () => {
    project = tempProject({ "AGENTS.md": "## 코딩 규칙\n\n- 하나\n" });
    writeFileSync(project.file("AGENTS.md"), "## 코딩 규칙\n\n- 하나\n- 사용자가 더한 줄\n");
    await applyRuleCandidate(ctx(() => true).ctx, candidate());
    expect(readFileSync(project.file("AGENTS.md"), "utf8")).toBe("## 코딩 규칙\n\n- 하나\n- 사용자가 더한 줄\n- 로그를 남기지 않는다\n");
  });

  it("대상: 루트 + 서브 프로젝트, 각자의 AGENTS.md 내용", () => {
    project = tempProject({ "AGENTS.md": "# 루트\n", "web/package.json": "{}", "api/pom.xml": "<project/>", "api/AGENTS.md": "## x\n" });
    const ts = ruleTargets(new ProjectFs(project.root, { files: settings.files }), settings);
    expect(ts.map((t) => [t.dir, t.text])).toEqual([
      ["", "# 루트\n"],
      ["api", "## x\n"],
      ["web", undefined],
    ]);
  });
});

describe("권한이 넓어지지 않음", () => {
  it("워크스페이스는 autoApplyAdditions·ruleTriggers 를 바꿀 수 없다", () => {
    const r = applyWorkspace(settings, { agentsMd: { autoApplyAdditions: true, ruleTriggers: ["무엇이든"] } });
    expect(r.settings.agentsMd.autoApplyAdditions).toBe(false);
    expect(r.settings.agentsMd.ruleTriggers).toEqual(settings.agentsMd.ruleTriggers);
    expect(r.rejected.map((x) => x.key).sort()).toEqual(["agentsMd.autoApplyAdditions", "agentsMd.ruleTriggers"]);
  });
});
