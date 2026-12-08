import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { compactMessages } from "../../src/agent/context.js";
import type { ChatMessage } from "../../src/model/types.js";
import { ProjectFs } from "../../src/fs/project-fs.js";
import { prepareAgentsMd, protectedPathsFrom, readAgentsMdAt, splitSections } from "../../src/project/agents-md.js";
import { settings, tempProject } from "../helpers/project.js";

const KEEP = ["수정 금지", "금지 명령"];

const BIG = [
  "# 웹 규칙",
  "머리말 설명 ".repeat(80),
  "",
  "## 빌드",
  "- npm run build",
  "설명 ".repeat(200),
  "",
  "## 수정 금지",
  "- `src/generated/**` — 생성 코드",
  "- dist/",
  "- ../밖.txt",
  "",
  "```md",
  "## 수정 금지 아님(코드 블록 안)",
  "```",
  "",
  "## 금지 명령 (배포)",
  "- npm publish",
].join("\n");

let cacheDir: string | undefined;
afterEach(() => {
  if (cacheDir !== undefined) rmSync(cacheDir, { recursive: true, force: true });
  cacheDir = undefined;
});

describe("AGENTS.md 절 나누기·보호 경로", () => {
  it("## 제목으로 나누고 코드 블록 안의 ## 는 제목이 아니다", () => {
    const { preamble, sections } = splitSections(BIG);
    expect(preamble.startsWith("# 웹 규칙")).toBe(true);
    expect(sections.map((s) => s.heading)).toEqual(["빌드", "수정 금지", "금지 명령 (배포)"]);
    expect(sections[1]?.text).toContain("## 수정 금지 아님(코드 블록 안)");
  });

  it("수정 금지 절의 경로를 그 폴더 기준으로 뽑고, 밖으로 나가는 경로는 버린다", () => {
    expect(protectedPathsFrom(BIG, "web")).toEqual(["web/src/generated/**", "web/dist/"]);
    expect(protectedPathsFrom(BIG, "")).toEqual(["src/generated/**", "dist/"]);
    expect(protectedPathsFrom("## 빌드\n- a.txt", "")).toEqual([]);
    expect(protectedPathsFrom("## 수정 금지\n\n- (없음)\n", "")).toEqual([]);
  });

  it(".agentignore 대상 AGENTS.md 는 읽지 않는다", () => {
    const p = tempProject({ "AGENTS.md": "x", "web/AGENTS.md": "y", ".agentignore": "web/AGENTS.md\n" });
    try {
      const fs = new ProjectFs(p.root, { files: settings.files });
      expect(readAgentsMdAt(fs, "")).toMatchObject({ kind: "ok", text: "x" });
      expect(readAgentsMdAt(fs, "web")).toEqual({ kind: "ignored", file: "web/AGENTS.md" });
      expect(readAgentsMdAt(fs, "api")).toEqual({ kind: "none" });
    } finally {
      p.cleanup();
    }
  });
});

describe("상한과 요약", () => {
  const prepare = (limit: number, summarize: (body: string, max: number) => Promise<string>) => {
    cacheDir ??= mkdtempSync(path.join(tmpdir(), "codeagent-rules-"));
    return prepareAgentsMd({ text: BIG, limit, keepHeadings: KEEP, cacheDir, summarize });
  };

  it("상한 안이면 그대로", async () => {
    const r = await prepare(100000, () => Promise.reject(new Error("부르면 안 된다")));
    expect(r).toMatchObject({ text: BIG, summarized: false, overLimit: false });
  });

  it("넘으면 금지 절은 원문, 나머지는 요약하고 내용 해시로 캐시한다", async () => {
    const bodies: string[] = [];
    const summarize = (body: string, max: number): Promise<string> => {
      bodies.push(body);
      expect(max).toBeGreaterThan(200);
      return Promise.resolve("- 빌드: npm run build");
    };
    const first = await prepare(1000, summarize);
    expect(first.summarized).toBe(true);
    expect(first.text.length).toBeLessThanOrEqual(1000);
    expect(first.text).toContain("- 빌드: npm run build");
    expect(first.text).toContain("## 수정 금지\n- `src/generated/**` — 생성 코드\n- dist/");
    expect(first.text).toContain("## 금지 명령 (배포)\n- npm publish");
    // 요약할 글에는 금지 절이 없다
    expect(bodies[0]).not.toContain("npm publish");
    expect(bodies[0]).toContain("npm run build");

    const second = await prepare(1000, () => Promise.reject(new Error("캐시가 있으면 부르지 않는다")));
    expect(second.text).toBe(first.text);
    expect(second.summaryFile).toBe(first.summaryFile);
    expect(readdirSync(cacheDir ?? "")).toHaveLength(1);
  });

  it("요약이 길면 자리에 맞게 자른다", async () => {
    const r = await prepare(900, () => Promise.resolve("가".repeat(5000)));
    expect(r.text.length).toBeLessThanOrEqual(900);
  });

  it("요약에 실패하면 앞부분만 싣고 알린다(금지 절은 그대로)", async () => {
    const r = await prepare(1000, () => Promise.reject(new Error("모델 없음")));
    expect(r).toMatchObject({ summarized: false, overLimit: true, summaryError: "모델 없음" });
    expect(r.text).toContain("## 금지 명령 (배포)\n- npm publish");
    expect(r.text.length).toBeLessThanOrEqual(1000);
  });

  it("금지 절만으로 상한을 넘어도 줄이지 않는다", async () => {
    const r = await prepare(50, () => Promise.reject(new Error("자리가 없어 부르지 않는다")));
    expect(r.keptOverLimit).toBe(true);
    expect(r.text).toContain("- npm publish");
    expect(r.text).toContain("- dist/");
  });
});

describe("압축", () => {
  it("대화 중에 실은 규칙 메시지는 요약하지 않고 남긴다", () => {
    const rules: ChatMessage = { role: "user", content: "# 서브 프로젝트 규칙(web/AGENTS.md)\n- 규칙" };
    const big = "x".repeat(4000);
    const messages: ChatMessage[] = [
      { role: "system", content: "s" },
      { role: "user", content: "goal" },
      { role: "assistant", content: "", toolCalls: [{ id: "1", name: "read_file", arguments: "{}" }] },
      { role: "tool", toolCallId: "1", name: "read_file", content: big },
      rules,
      { role: "assistant", content: "", toolCalls: [{ id: "2", name: "read_file", arguments: "{}" }] },
      { role: "tool", toolCallId: "2", name: "read_file", content: big },
      { role: "assistant", content: "", toolCalls: [{ id: "3", name: "read_file", arguments: "{}" }] },
      { role: "tool", toolCallId: "3", name: "read_file", content: big },
      { role: "assistant", content: "", toolCalls: [{ id: "4", name: "read_file", arguments: "{}" }] },
      { role: "tool", toolCallId: "4", name: "read_file", content: big },
    ];
    const without = compactMessages(messages, 2, 2000);
    expect(without.messages).not.toContain(rules);
    const kept = compactMessages(messages, 2, 2000, (m) => m === rules);
    expect(kept.removedMessages).toBeGreaterThan(0);
    expect(kept.messages[2]).toBe(rules);
  });
});
