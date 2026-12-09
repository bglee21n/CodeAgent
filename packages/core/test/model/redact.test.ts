import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { Agent, REDACTED_ARGUMENT } from "../../src/agent/agent.js";
import type { TaskEvent } from "../../src/agent/events.js";
import { DEFAULT_SETTINGS } from "../../src/config/defaults.js";
import { parseSettings } from "../../src/config/load.js";
import type { ModelProfile } from "../../src/config/schema.js";
import { ModelError } from "../../src/model/errors.js";
import { guardExternal } from "../../src/model/external.js";
import { OpenAICompatibleProvider } from "../../src/model/openai.js";
import { REDACTION_MARK, containsRedactionMark, redactMessages, redactText } from "../../src/model/redact.js";
import type { ChatMessage, ModelEvent } from "../../src/model/types.js";
import { delta, sse, startFakeServer, type FakeServer } from "../helpers/fake-server.js";
import { tempProject, type TempProject } from "../helpers/project.js";

const settings = parseSettings(DEFAULT_SETTINGS, "test");
const gemma = settings.profiles["gemma-small"] as ModelProfile;

describe("redactText — 가리는 것(M33)", () => {
  const hit: Array<[string, string, string]> = [
    ["개인 키 블록", "-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----", "private_key"],
    ["AWS 키", "key AKIAABCDEFGHIJKLMNOP here", "cloud_key"],
    ["sk- 키", "OPENAI=sk-abcdefghijklmnopqrstuvwx", "cloud_key"],
    ["GitHub 토큰", "ghp_abcdefghijklmnopqrstuvwxyz0123456789", "cloud_key"],
    ["JWT", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U", "jwt"],
    ["Bearer", 'fetch(u, { headers: { Authorization: "Bearer abcdefghijklmnop1234" } })', "bearer"],
    ["URL 비밀번호", "postgres://app:S3cret!pw@db.local:5432/app", "connection_string"],
    ["ADO 연결 문자열", "Server=db;User Id=sa;Password=P@ssw0rd;Database=x", "connection_string"],
    ["따옴표 리터럴", 'const password = "hunter22";', "assignment"],
    ["JSON 키", '{ "apiKey": "abc123def456" }', "assignment"],
    ["접두어 붙은 키", "dbPassword: 'letmein99'", "assignment"],
    [".env 줄", "API_TOKEN=abcd1234xyz", "config_line"],
    [".env 줄(식별자 모양 값도 대문자 키면)", "export DB_PASSWORD=letmein", "config_line"],
    ["properties 줄", "spring.datasource.password=Pa55word", "config_line"],
    ["yaml 줄", "  password: Pa55word", "config_line"],
    ["read_file 줄 번호", "12\tSECRET_KEY=abcd1234", "config_line"],
    ["search_text 위치", "conf/app.env:3: API_TOKEN=abcd1234", "config_line"],
  ];
  for (const [name, text, kind] of hit) {
    it(name, () => {
      const r = redactText(text);
      expect(r.counts[kind as keyof typeof r.counts]).toBeGreaterThanOrEqual(1);
      expect(r.text).toContain(`${REDACTION_MARK}${kind}]`);
    });
  }

  it("값만 바꾸고 키·따옴표·구분자는 남긴다", () => {
    expect(redactText('const password = "hunter22";').text).toBe(`const password = "${REDACTION_MARK}assignment]";`);
    expect(redactText("postgres://app:pw1234@db/app").text).toBe(`postgres://app:${REDACTION_MARK}connection_string]@db/app`);
    expect(redactText("API_TOKEN=abcd1234xyz\r").text).toBe(`API_TOKEN=${REDACTION_MARK}config_line]\r`);
  });

  it("알려진 비밀값은 어디에 있어도(정확 일치), 짧은 값은 가리지 않는다", () => {
    const r = redactText("토큰 zz-internal-123 을 썼다 zz-internal-123", ["zz-internal-123", "abc"]);
    expect(r.text).toBe(`토큰 ${REDACTION_MARK}known_secret] 을 썼다 ${REDACTION_MARK}known_secret]`);
    expect(r.counts.known_secret).toBe(2);
    expect(redactText("abc abc", ["abc"]).text).toBe("abc abc");
  });
});

describe("redactText — 가리지 않는 것(코드를 깨지 않는다)", () => {
  const pass: Array<[string, string]> = [
    ["코드 식", "password = getInput();"],
    ["함수 인자", "login(user, password)"],
    ["변수 이름에 붙은 낱말", 'passwordHash = "sha256"'],
    ["tokenizer", 'tokenizer = "bert-base"'],
    ["빈 값·짧은 값", 'password = ""; pwd = "ab"'],
    ["템플릿", 'password = "${DB_PASSWORD}"'],
    ["화면 문구(공백)", 'label = "Enter your password here"'],
    ["HTML 입력 형식", '<input type="password" name="password">'],
    ["소문자 키에 식별자 값", "token = token_cache"],
    ["환경변수 참조", "password: ${DB_PW}"],
    ["주소(비밀번호 없음)", "https://example.com/path?q=1"],
    ["이미 가린 값", `password = "${REDACTION_MARK}assignment]"`],
  ];
  for (const [name, text] of pass) {
    it(name, () => {
      expect(redactText(text).text).toBe(text);
    });
  }

  it("두 번 걸러도 같다(이전 대화의 가린 자리를 다시 세지 않는다)", () => {
    const once = redactText('const password = "hunter22";\nAPI_TOKEN=abcd1234xyz').text;
    const twice = redactText(once);
    expect(twice.text).toBe(once);
    expect(Object.keys(twice.counts)).toEqual([]);
  });
});

describe("redactMessages", () => {
  it("모든 메시지 자리(시스템·사용자·도구 결과·도구 호출 인자·추론)를 걸러 내고 입력은 바꾸지 않는다", () => {
    const secret = "known-secret-value";
    const messages: ChatMessage[] = [
      { role: "system", content: `AGENTS.md: ${secret}` },
      { role: "user", content: `이 키로: ${secret}` },
      { role: "assistant", content: "읽는다", toolCalls: [{ id: "c1", name: "read_file", arguments: JSON.stringify({ path: secret }) }], reasoning: secret },
      { role: "tool", toolCallId: "c1", name: "read_file", content: `1\tAPI_TOKEN=${secret}` },
    ];
    const before = JSON.stringify(messages);
    const r = redactMessages(messages, [secret]);
    expect(JSON.stringify(r.messages)).not.toContain(secret);
    expect(r.counts.known_secret).toBe(5);
    expect(r.total).toBe(5);
    expect(JSON.stringify(messages)).toBe(before);
  });

  it("가림 표시 찾기", () => {
    expect(containsRedactionMark({ old_text: `x = "${REDACTION_MARK}assignment]"` })).toBe(true);
    expect(containsRedactionMark({ old_text: "x" })).toBe(false);
  });
});

describe("외부 공급자 관문(model/external.ts)", () => {
  let server: FakeServer | undefined;
  afterEach(async () => {
    await server?.close();
    server = undefined;
  });

  const external = (url: string, apiKey = "provider-key-123456"): OpenAICompatibleProvider =>
    new OpenAICompatibleProvider({ baseUrl: url, model: "big", apiKey, profile: gemma, timeouts: settings.timeouts, retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 }, external: true });

  it("외부 연결이면 가짜 공급자가 받은 본문에 비밀값이 없고, external_send 로 크기·가린 수를 알린다", async () => {
    server = await startFakeServer(sse(delta({ content: "ok" }, "stop")));
    const events: ModelEvent[] = [];
    await external(server.url).chat(
      {
        messages: [
          { role: "system", content: "규칙" },
          { role: "user", content: 'config: password = "hunter22", 모델 키 provider-key-123456, 도구 토큰 tool-token-abcdef' },
        ],
      },
      { secrets: ["tool-token-abcdef"], onEvent: (e) => events.push(e) },
    );
    const body = JSON.stringify(server.requests[0]?.body);
    for (const leaked of ["hunter22", "provider-key-123456", "tool-token-abcdef"]) expect(body).not.toContain(leaked);
    const sent = events.find((e) => e.type === "external_send");
    expect(sent).toMatchObject({ type: "external_send", total: 3, redacted: { assignment: 1, known_secret: 2 } });
    expect(sent?.type === "external_send" && sent.bytes).toBeGreaterThan(0);
    // 인증 머리는 그대로(가리는 것은 본문뿐)
    expect(server.requests[0]?.headers.authorization).toBe("Bearer provider-key-123456");
  });

  it("사내 연결(external 아님)은 거르지 않는다(지금 동작 유지)", async () => {
    server = await startFakeServer(sse(delta({ content: "ok" }, "stop")));
    const internal = new OpenAICompatibleProvider({ baseUrl: server.url, model: "m", profile: gemma, timeouts: settings.timeouts, retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 } });
    const events: ModelEvent[] = [];
    await internal.chat({ messages: [{ role: "user", content: 'password = "hunter22"' }] }, { onEvent: (e) => events.push(e) });
    expect(JSON.stringify(server.requests[0]?.body)).toContain("hunter22");
    expect(events.some((e) => e.type === "external_send")).toBe(false);
  });

  it("필터가 실패하면 보내지 않는다(redaction_failed, 재시도 없음)", async () => {
    server = await startFakeServer(sse(delta({ content: "ok" }, "stop")));
    const broken = [{ role: "user", content: 12 }] as unknown as ChatMessage[];
    const error = await external(server.url).chat({ messages: broken }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ModelError);
    expect((error as ModelError).code).toBe("redaction_failed");
    expect((error as ModelError).retryable).toBe(false);
    expect(server.requests).toHaveLength(0);
    expect(() =>
      guardExternal({ messages: [] }, [], () => {
        throw new Error("boom");
      }),
    ).toThrow(/보내지 않았습니다/);
  });
});

describe.runIf(process.platform === "win32")("가림 표시가 든 도구 호출 거부(M33)", () => {
  let home: TempProject;
  let project: TempProject | undefined;
  let server: FakeServer | undefined;
  const saved = process.env.CODEAGENT_HOME;
  beforeAll(() => {
    home = tempProject();
    process.env.CODEAGENT_HOME = home.base;
  });
  afterAll(() => {
    if (saved === undefined) delete process.env.CODEAGENT_HOME;
    else process.env.CODEAGENT_HOME = saved;
    home.cleanup();
  });
  afterEach(async () => {
    await server?.close();
    server = undefined;
    project?.cleanup();
    project = undefined;
  });

  it("외부 모델이 가린 값을 수정 인자에 쓰면 실행하지 않고 사람이 넣으라고 돌려준다. 파일은 그대로, 비밀값은 밖으로 나가지 않는다", async () => {
    project = tempProject({ "app.env": "API_TOKEN=abcd1234xyz\nMODE=dev\n" });
    const toolCall = (name: string, args: unknown) =>
      sse(delta({ tool_calls: [{ index: 0, id: `c-${name}`, function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls"));
    server = await startFakeServer(
      toolCall("read_file", { path: "app.env" }),
      toolCall("edit_file", { path: "app.env", old_text: `API_TOKEN=${REDACTION_MARK}config_line]`, new_text: "API_TOKEN=new" }),
      sse(delta({ content: "토큰은 사람이 넣어야 합니다." }, "stop")),
    );
    const events: TaskEvent[] = [];
    const agent = new Agent({
      projectRoot: project.root,
      settings,
      provider: new OpenAICompatibleProvider({ baseUrl: server.url, model: "big", profile: gemma, timeouts: settings.timeouts, retry: { attempts: 1, baseDelayMs: 0, maxDelayMs: 0 }, external: true }),
      profile: gemma,
      modelLabel: "cloud",
      mode: "auto",
      plan: false,
      verify: false,
      approver: () => Promise.resolve({ approved: true }),
      dirs: { configDir: path.join(home.base, "config"), dataDir: path.join(home.base, "data") },
      onEvent: (e) => events.push(e),
    });
    const result = await agent.run("토큰을 바꿔라");
    expect(result.status).toBe("done");
    expect(readFileSync(project.file("app.env"), "utf8")).toBe("API_TOKEN=abcd1234xyz\nMODE=dev\n");
    for (const request of server.requests) expect(JSON.stringify(request.body)).not.toContain("abcd1234xyz");
    const refused = events.find((e) => e.type === "tool_result" && e.tool === "edit_file");
    expect(refused).toMatchObject({ ok: false });
    expect(JSON.stringify(server.requests[2]?.body)).toContain(REDACTED_ARGUMENT.slice(0, 20));
    const sends = events.filter((e) => e.type === "external_send");
    expect(sends).toHaveLength(3);
    expect(sends.some((e) => e.type === "external_send" && e.redacted.config_line === 1)).toBe(true);
    expect(existsSync(result.logFile)).toBe(true);
    expect(readFileSync(result.logFile, "utf8")).toContain('"type":"external_send"');
  }, 60000);
});
