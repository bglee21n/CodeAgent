/**
 * 사용자 설정의 스키마(PRD 7.6, 1단계 구현 계획 M1).
 * 1단계는 사용자 범위 설정 파일 하나다. 2단계 설정 화면도 같은 스키마를 쓴다.
 */
import { z } from "zod";

export const REASONING_LEVELS = ["off", "low", "medium", "high"] as const;
export const ReasoningLevelSchema = z.enum(REASONING_LEVELS);
export type ReasoningLevel = z.infer<typeof ReasoningLevelSchema>;

/** 요청 본문에 그대로 더하는 값(예: temperature, reasoning_effort). */
const RequestParamsSchema = z.record(z.string(), z.unknown());

export const ModelProfileSchema = z
  .strictObject({
    description: z.string().optional(),
    /** 에이전트가 한 작업에 쓰는 컨텍스트 예산(토큰). 넘으면 압축한다(PRD 6장, 7.7). */
    contextBudget: z.int().positive(),
    /** 한 작업의 최대 단계 수 */
    maxSteps: z.int().positive(),
    /** native: 모델의 도구 호출 / json_text: JSON 텍스트를 받아 검증(PRD 15.2) */
    toolCallMode: z.enum(["native", "json_text"]),
    /** 도구 호출 형식이 틀렸을 때 오류를 붙여 다시 묻는 횟수 */
    toolCallRetries: z.int().min(0).max(10),
    /** AGENTS.md 한 파일을 싣는 글자 상한(넘으면 금지 절은 원문, 나머지는 요약 — 2단계 M12). 없으면 12000 */
    agentsMdFileChars: z.int().positive().optional(),
    /** 한 작업에 싣는 AGENTS.md 전체 글자 상한. 없으면 24000 */
    agentsMdTotalChars: z.int().positive().optional(),
    /** 공통 추론 강도 → 이 모델의 요청 파라미터(PRD 15.6). levels 에 없는 단계는 고를 수 없다. */
    reasoning: z
      .strictObject({
        default: ReasoningLevelSchema,
        levels: z.partialRecord(ReasoningLevelSchema, RequestParamsSchema),
      })
      .refine((r) => r.levels[r.default] !== undefined, {
        message: "default 단계가 levels 에 없습니다",
        path: ["default"],
      }),
    /** 추론 내용을 다음 턴에 넣을지(PRD 5장). 기본은 넣지 않는다. */
    keepReasoning: z.boolean(),
    /** 검증 명령이 실패한 뒤 고쳐서 다시 검증하게 하는 횟수(PRD 7.1). 넘으면 verify_failed 로 끝낸다 */
    verifyRetries: z.int().min(0).max(10).default(2),
    params: RequestParamsSchema.default({}),
  });
export type ModelProfile = z.infer<typeof ModelProfileSchema>;

/** 1M 토큰당 단가(5단계 M35). 설정 값 — 코드에 단가를 두지 않는다. 캐시 단가가 없으면 입력 단가 */
export const ModelCostSchema = z.strictObject({
  currency: z.string().regex(/^[A-Z]{3}$/, "통화 코드 세 글자(USD·KRW)"),
  inputPer1M: z.number().min(0),
  outputPer1M: z.number().min(0),
  cachedInputPer1M: z.number().min(0).optional(),
});
export type ModelCost = z.infer<typeof ModelCostSchema>;

/** 모델 연결의 API 형식(5단계 M34) */
export const MODEL_APIS = ["openai", "anthropic"] as const;
export type ModelApi = (typeof MODEL_APIS)[number];

export const ModelConnectionSchema = z.strictObject({
  id: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "소문자·숫자·._- 만 씁니다"),
  label: z.string().optional(),
  /** API 주소(…/v1). 개발 중에는 로컬 Ollama, 반입 뒤에는 모델 서버, 상용이면 공급자 주소. */
  baseUrl: z.url({ protocol: /^https?$/ }),
  /**
   * API 형식(5단계 M34). openai: Chat Completions(Ollama·vLLM·OpenAI 호환 공급자) / anthropic: Messages API.
   * 공급자는 바뀔 수 있다 — 형식만 맞으면 모델 연결을 등록해 쓴다(codeagent model add).
   */
  api: z.enum(MODEL_APIS).default("openai"),
  model: z.string().min(1),
  profile: z.string().min(1),
  /** 외부(상용) 공급자인지. 5단계 상용 모델 정책의 기준이 된다. */
  external: z.boolean(),
  /** 단가(5단계 M35). 없으면 토큰 수만 센다. 같은 프로필을 여러 공급자가 쓰므로 프로필이 아니라 연결에 둔다 */
  cost: ModelCostSchema.optional(),
  /** 인증 키를 담은 환경변수 이름. 키 값 자체는 설정에 쓰지 않는다. */
  apiKeyEnv: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/).optional(),
  /** codeagent login 으로 보관한 토큰의 이름(Windows DPAPI, 사용자 데이터 폴더). apiKeyEnv 와 함께 쓰지 않는다. */
  secret: z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, "소문자·숫자·._- 만 씁니다").optional(),
});
export type ModelConnection = z.infer<typeof ModelConnectionSchema>;

/** 검증 명령 하나. 조건이 있으면 프로젝트 루트가 맞을 때만 돈다(설정 파일이 없는 도구를 돌리지 않게). */
export const VerifyCommandSchema = z.union([
  z.string().min(1),
  z.strictObject({
    run: z.string().min(1),
    /** 루트에 이 글롭에 맞는 파일이 하나라도 있을 때만 */
    ifFiles: z.array(z.string().min(1)).min(1).optional(),
    /** package.json 의 scripts 에 이 이름이 있고 npm init 기본값이 아닐 때만 */
    ifPackageScript: z.string().min(1).optional(),
  }),
]);
export type VerifyCommand = z.infer<typeof VerifyCommandSchema>;

/** 내장 검사기 이름(4단계 M28) */
export const VERIFY_CHECKERS = ["nexacro-lint"] as const;
export type VerifyChecker = (typeof VERIFY_CHECKERS)[number];

export const LanguageProfileSchema = z.strictObject({
  /** 이 언어로 판정하는 파일 이름(글롭) */
  detect: z.array(z.string().min(1)).min(1),
  /** 더해서 package.json 의 dependencies·devDependencies 에 이 패키지가 있어야 한다(react 처럼 node 위의 프로필) */
  ifDependency: z.string().min(1).optional(),
  /** 검증 명령(테스트·빌드·린트, PRD 7.4) */
  verifyCommands: z.array(VerifyCommandSchema),
  /** 내장 검사기(4단계 M28). 셸을 거치지 않고 검증 단계에서 돈다 — 이번 작업에서 새로 생긴 진단만 실패 */
  verifyCheckers: z.array(z.enum(VERIFY_CHECKERS)).optional(),
  /** 보호 파일(두 모드 모두 승인, PRD 7.4) */
  protectedFiles: z.array(z.string().min(1)),
});
export type LanguageProfile = z.infer<typeof LanguageProfileSchema>;

export const FilesSettingsSchema = z.strictObject({
  /** .agentignore 기본값(gitignore 문법). 읽기·검색·외부 전송을 모두 막는다(PRD 7.2). */
  ignore: z.array(z.string().min(1)),
  /** 검색에서 뺄 경로(gitignore 문법). 프로젝트의 .gitignore 도 함께 따른다. */
  searchExclude: z.array(z.string().min(1)),
  /** 에이전트가 쓰지 못하는 파일·폴더 이름(경로 어디에 있어도) */
  forbiddenNames: z.array(z.string().min(1)),
  /**
   * 에이전트가 쓰지 못하는 경로(gitignore 문법, 프로젝트 기준 — PRD 7.2 "에이전트 설정 파일").
   * 기본은 워크스페이스 설정 파일(/.vscode/settings.json). 승인을 받아도 쓰지 못한다. 워크스페이스는 더하기만 한다
   */
  forbiddenPaths: z.array(z.string().min(1)).default(["/.vscode/settings.json"]),
  /** 읽기 도구가 한 번에 돌려주는 최대 줄 수 */
  maxReadLines: z.int().positive(),
  /** 이보다 큰 파일은 읽지 않는다 */
  maxFileBytes: z.int().positive(),
  /** 검색 결과 최대 개수 */
  maxSearchResults: z.int().positive(),
  /** 새 파일의 인코딩·줄바꿈 */
  newFileEncoding: z.enum(["utf8", "utf8-bom", "cp949"]),
  newFileEol: z.enum(["lf", "crlf"]),
});
export type FilesSettings = z.infer<typeof FilesSettingsSchema>;

export const ShellSettingsSchema = z.strictObject({
  /** 명령을 실행·파싱하는 PowerShell */
  executable: z.string().min(1),
  /** 명령 하나의 기본·최대 시간 */
  defaultTimeoutMs: z.int().positive(),
  maxTimeoutMs: z.int().positive(),
  /** 모델에게 돌려줄 출력의 최대 바이트(넘으면 앞뒤 절반씩만 남긴다) */
  maxOutputBytes: z.int().positive(),
  /** 자식 프로세스에 넘길 환경변수(대소문자 무시). 나머지는 넘기지 않는다(비밀값 차단). */
  envAllow: z.array(z.string().min(1)),
  /** 자식 프로세스에 덧씌울 환경변수 */
  envSet: z.record(z.string(), z.string()),
});
export type ShellSettings = z.infer<typeof ShellSettingsSchema>;

export const PolicySettingsSchema = z.strictObject({
  /** 시작 모드(PRD 7.4) */
  defaultMode: z.enum(["approve", "auto"]),
  /** 자동 모드를 고를 수 있는지(3단계 M21). 워크스페이스는 끄기만 한다 — 끄면 기본 모드도 승인 모드가 된다 */
  allowAuto: z.boolean(),
  /** 언어 프로필과 별도로 늘 지키는 보호 파일(protected.ts 의 패턴 규칙) */
  protectedFiles: z.array(z.string().min(1)),
  /**
   * 허용 명령 목록(PRD 7.6): 조회로 보고 자동 실행할 명령("node --version", "java -version" 처럼 공백으로 나눈 앞부분).
   * 뒤에 더 붙는 인자는 프로젝트 안 경로만 받는다(검증 명령과 같은 규칙). 내장 조회 명령(Get-Content·git status 등)은
   * 명령마다 인자 규칙이 달라 shell/commands.ts 의 표에 있고, 이 목록은 그 위에 더한다. 형상 관리·패키지 관리자·
   * 삭제·네트워크 명령 이름은 여기 적어도 무시한다. 사용자 범위에만 — 워크스페이스는 빼기만 한다
   */
  allowedCommands: z.array(z.string().min(1)).default([]),
});
export type PolicySettings = z.infer<typeof PolicySettingsSchema>;

export const CheckpointSettingsSchema = z.strictObject({
  /** 파일을 바꿀 수 있는 도구 앞에서 체크포인트를 만든다(PRD 15.4) */
  enabled: z.boolean(),
  /** 이보다 큰 파일은 체크포인트에 넣지 않는다(복원되지 않는다) */
  maxFileBytes: z.int().positive(),
});
export type CheckpointSettings = z.infer<typeof CheckpointSettingsSchema>;

export const VcsSettingsSchema = z.strictObject({
  /** svn 실행 파일. 없으면 VS Code svn-scm 의 svn.path → PATH */
  svnPath: z.string().min(1).optional(),
  /** 작업 사본 잠금(E155004) 재시도 */
  lockRetries: z.int().min(0).max(10),
  lockRetryDelayMs: z.int().min(0),
  /**
   * SVN 서버를 부르는 조회(svn log, svn status -u)를 자동으로 돌릴지(PRD 15.9). 끄면 network 등급(승인)이다.
   * 워크스페이스는 끄기만 한다.
   */
  svnServerQueries: z.boolean().default(true),
});
export type VcsSettings = z.infer<typeof VcsSettingsSchema>;

/**
 * 상용(외부) 모델 허용 정책(5단계 M32, PRD 5장·7.6). 기본 차단 — external 모델은 enabled 이고 이 프로젝트가
 * projects 에 있고 신뢰한 폴더일 때만 고를 수 있다(판정은 config/commercial.ts 한 곳).
 * 사용자 범위에만 — 워크스페이스는 enabled 를 끄기만 한다. 이 설정을 켠 PC 가 인터넷 가능 PC 다(탐지하지 않는다).
 */
export const CommercialSettingsSchema = z.strictObject({
  enabled: z.boolean().default(false),
  /** 허용한 프로젝트 폴더(그 아래 폴더도 허용). codeagent model allow 로 더한다 */
  projects: z.array(z.string().min(1)).default([]),
  /**
   * 월 한도(5단계 M35). 이번 달 외부 모델 비용(이 통화)이 넘으면 외부 모델로 작업을 시작하지 않고, 작업 중이면 멈춘다
   * (경고가 아니라 막기). 단가가 없는 연결의 호출은 세지 못한다 — 외부 모델에는 단가를 적는다.
   */
  monthlyLimit: z.strictObject({ currency: z.string().regex(/^[A-Z]{3}$/), amount: z.number().positive() }).optional(),
});
export type CommercialSettings = z.infer<typeof CommercialSettingsSchema>;

/** 프로필에 AGENTS.md 상한이 없을 때 */
export const AGENTS_MD_FILE_CHARS = 12000;
export const AGENTS_MD_TOTAL_CHARS = 24000;

export const AgentsMdSettingsSchema = z.strictObject({
  /**
   * 상한을 넘어도 요약하지 않고 원문 그대로 싣는 절의 제목(## 다음 글, 앞부분 일치).
   * 이 중 "수정 금지" 절의 경로는 보호 파일에 더한다.
   */
  keepHeadings: z.array(z.string().min(1)),
  /**
   * 규칙 후보 거르기 표현(4단계 M30). 지시문에서 이 표현이 든 문장만 모델에 보내 AGENTS.md 규칙 후보를 만든다.
   * 사용자 범위에만(워크스페이스는 바꿀 수 없다). 빈 목록이면 후보를 만들지 않는다.
   */
  ruleTriggers: z.array(z.string().min(1)),
  /** 충돌 없는 규칙 추가를 승인 없이 쓰고 diff 를 보고한다(기본 끔). 사용자 범위에만 — 워크스페이스로 켤 수 없다 */
  autoApplyAdditions: z.boolean(),
});
export type AgentsMdSettings = z.infer<typeof AgentsMdSettingsSchema>;

/**
 * 내장 도구 이름(4단계 M25). 등록 도구는 이 이름을 쓸 수 없다 — 시험이 실제 도구 목록과 맞춘다.
 * 설정이 도구 모듈을 import 하지 않도록 여기에 둔다.
 */
export const BUILTIN_TOOL_NAMES = [
  "read_file",
  "find_files",
  "search_text",
  "edit_file",
  "write_file",
  "run_command",
  "vcs_status",
  "vcs_diff",
  "vcs_log",
  "vcs_revert",
  "vcs_commit",
  "diagnostics",
  "find_definition",
  "find_references",
  "nexacro_lint",
] as const;

/** 등록 도구의 인자 하나. JSON Schema 전체 대신 이것만 받는다(모델에 싣는 형식·검증이 내장 도구와 같아진다) */
/** 정책 등급(PRD 15.3) — policy/grades.ts 의 GRADES 와 같다(시험이 맞춘다) */
export const GradeSchema = z.enum(["read", "write", "write_protected", "verify", "exec", "network", "destructive"]);

export const ToolParameterSchema = z.strictObject({
  type: z.enum(["string", "number", "integer", "boolean"]),
  description: z.string().optional(),
  /** string 일 때 고를 수 있는 값 */
  enum: z.array(z.string().min(1)).min(1).optional(),
  /** 기본 true */
  required: z.boolean().optional(),
});
export type ToolParameter = z.infer<typeof ToolParameterSchema>;

export const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const PARAM_NAME = /^[a-z][a-zA-Z0-9_]{0,63}$/;
const SECRET_NAME = /^[a-z0-9][a-z0-9._-]*$/;

export const RegisteredToolRunSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    /** 실행 파일을 셸 없이(인자 하나하나를 따로) 부른다. 작업 폴더는 프로젝트 루트 */
    kind: z.literal("command"),
    /** .bat·.cmd 는 받지 않는다 — cmd.exe 가 인자를 다시 해석해 인자 하나가 명령이 될 수 있다 */
    executable: z
      .string()
      .min(1)
      .refine((v) => !/\.(bat|cmd)$/i.test(v.trim()), { message: ".bat·.cmd 는 등록할 수 없습니다(cmd.exe 가 인자를 다시 해석한다) — 실행 파일(.exe)을 직접 적습니다" }),
    /** 인자 틀. "{이름}" 은 입력 값, "{projectRoot}" 는 프로젝트 폴더. 값이 없는(선택) 인자가 든 항목은 뺀다 */
    args: z.array(z.string()),
    timeoutMs: z.int().positive().optional(),
  }),
  z.strictObject({
    /** 입력을 JSON 본문으로 POST 한다. 주소는 여기 적은 것만(입력으로 바꿀 수 없다) */
    kind: z.literal("http"),
    url: z.url({ protocol: /^https?$/ }),
    /** Authorization: Bearer 로 보낼 토큰의 이름(로그인 명령으로 보관한 비밀값) */
    secret: z.string().regex(SECRET_NAME, "소문자·숫자·._- 만 씁니다").optional(),
    timeoutMs: z.int().positive().optional(),
  }),
]);
export type RegisteredToolRun = z.infer<typeof RegisteredToolRunSchema>;

export const RegisteredToolSchema = z.strictObject({
  name: z.string().regex(TOOL_NAME, "소문자로 시작하는 소문자·숫자·_ 만 씁니다"),
  description: z.string().min(1),
  parameters: z.record(z.string().regex(PARAM_NAME, "영문자로 시작하는 영문·숫자·_ 만 씁니다"), ToolParameterSchema).default({}),
  /** 정책 등급(PRD 15.3). 등록만 하면 기존 모드 정책이 그대로 적용된다 */
  grade: GradeSchema,
  /** policy: 등급대로 / always: 늘 승인(승인을 더할 수만 있다) */
  approval: z.enum(["policy", "always"]).default("policy"),
  run: RegisteredToolRunSchema,
});
export type RegisteredTool = z.infer<typeof RegisteredToolSchema>;

export const ToolsSettingsSchema = z.strictObject({
  /** 사용자가 등록한 도구(PRD 7.3). 사용자 범위에만 — 워크스페이스는 disabled 로 끄기만 한다 */
  registered: z.array(RegisteredToolSchema),
  /** 끈 도구 이름(등록 도구) */
  disabled: z.array(z.string().min(1)),
});
export type ToolsSettings = z.infer<typeof ToolsSettingsSchema>;

/** MCP 서버 id. 도구 이름은 "<id>__<서버의 도구 이름>" 으로 싣는다 */
export const MCP_SERVER_ID = /^[a-z][a-z0-9_]{0,23}$/;
/** 등록 도구 이름에 쓸 수 없는 구분자(MCP 도구 이름에 쓴다) */
export const MCP_NAME_SEPARATOR = "__";

export const McpServerSchema = z.strictObject({
  id: z
    .string()
    .regex(MCP_SERVER_ID, "소문자로 시작하는 소문자·숫자·_ 만, 24자까지 씁니다")
    .refine((v) => !v.includes(MCP_NAME_SEPARATOR), { message: "__ 는 쓸 수 없습니다" }),
  description: z.string().optional(),
  /** 서버 실행 파일. 셸 없이 띄운다(.bat·.cmd 는 받지 않는다 — 등록 도구 command 와 같다) */
  command: z
    .string()
    .min(1)
    .refine((v) => !/\.(bat|cmd)$/i.test(v.trim()), { message: ".bat·.cmd 는 등록할 수 없습니다(cmd.exe 가 인자를 다시 해석한다) — 실행 파일(.exe)을 직접 적습니다" }),
  /** 인자. "{projectRoot}" 는 프로젝트 폴더로 바꾼다. 작업 폴더는 프로젝트가 아니라 사용자 데이터 폴더다 */
  args: z.array(z.string()).default([]),
  /** 더할 환경변수(비밀값이 아닌 값). 나머지는 셸 허용 목록(shell.envAllow)만 넘긴다 */
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).default({}),
  /** 환경변수 이름 → 비밀값 이름(보관소에서 읽어 넘긴다, 설정 파일에 값을 쓰지 않는다) */
  secretEnv: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string().regex(SECRET_NAME, "소문자·숫자·._- 만 씁니다")).default({}),
  /**
   * 도구별 등급. 없는 도구는 exec(승인). 서버가 알려 주는 annotations(readOnlyHint 등)는 믿지 않는다(PRD 7.3) —
   * 낮추는 것은 사용자가 여기에 적을 때만이다.
   */
  grades: z.record(z.string().min(1), GradeSchema).default({}),
  /** 시작(initialize·tools/list)과 도구 호출 한 번의 제한 시간. 없으면 셸 기본값(호출은 셸 최대값까지) */
  startTimeoutMs: z.int().positive().optional(),
  callTimeoutMs: z.int().positive().optional(),
});
export type McpServer = z.infer<typeof McpServerSchema>;

export const McpSettingsSchema = z.strictObject({
  /** 외부 도구 서버(MCP, stdio). 사용자 범위에만 — 서버 실행 명령을 저장소가 정하지 못하게 */
  servers: z.array(McpServerSchema),
  /** 끈 서버 id. 워크스페이스는 더하기만 한다 */
  disabled: z.array(z.string().min(1)),
});
export type McpSettings = z.infer<typeof McpSettingsSchema>;

/** 편집기 언어 기능(4단계 M27, 확장에서만) */
export const LspSettingsSchema = z.strictObject({
  /** 파일을 고친 뒤 그 파일에 새로 생긴 오류를 도구 결과 끝에 붙인다 */
  diagnosticsAfterEdit: z.boolean(),
  /** 언어 서버의 진단·응답을 기다리는 상한 */
  waitMs: z.int().min(100).max(60000),
  /** 한 번에 보여 주는 진단·위치 수 */
  maxItems: z.int().min(1).max(500),
});
export type LspSettings = z.infer<typeof LspSettingsSchema>;

export const SettingsSchema = z
  .strictObject({
    version: z.literal(1),
    defaultModel: z.string().min(1),
    models: z.array(ModelConnectionSchema).min(1),
    profiles: z.record(z.string(), ModelProfileSchema),
    timeouts: z.strictObject({
      /** 요청을 보내고 응답 머리를 받을 때까지 */
      connectMs: z.int().positive(),
      /** 스트리밍 중 조각 사이 최대 간격(게이트웨이 대기 중에는 순번 알림 사이 간격) */
      idleMs: z.int().positive(),
      /** 게이트웨이 대기열에서 기다리는 전체 시간 */
      queueMs: z.int().positive(),
      /** 처리가 시작된 뒤(응답 머리 또는 대기 끝 알림) 첫 응답 조각까지 */
      firstTokenMs: z.int().positive(),
      /** 요청 하나의 전체 시간(대기열에서 기다린 시간은 빼고) */
      totalMs: z.int().positive(),
    }),
    retry: z.strictObject({
      attempts: z.int().min(1).max(10),
      baseDelayMs: z.int().min(0),
      maxDelayMs: z.int().min(0),
    }),
    languages: z.record(z.string(), LanguageProfileSchema),
    files: FilesSettingsSchema,
    shell: ShellSettingsSchema,
    policy: PolicySettingsSchema,
    checkpoint: CheckpointSettingsSchema,
    vcs: VcsSettingsSchema,
    agentsMd: AgentsMdSettingsSchema,
    tools: ToolsSettingsSchema,
    mcp: McpSettingsSchema,
    lsp: LspSettingsSchema,
    commercial: CommercialSettingsSchema.default({ enabled: false, projects: [] }),
    /**
     * 작업별 모델 자동 선택(5단계 M36, 기본 끔, 사용자 범위). plan: 계획 호출만 이 모델로(예: 상용으로 계획, 로컬로 실행).
     * 결정론적 규칙뿐 — 작업 성격을 LLM 으로 나누지 않는다. 허용 정책(M32)에 걸리면 작업 모델로 계획하고 알린다.
     */
    routing: z.strictObject({ plan: z.string().min(1).optional() }).default({}),
  })
  .superRefine((s, ctx) => {
    const serverIds = new Set<string>();
    s.mcp.servers.forEach((m, i) => {
      if (serverIds.has(m.id)) ctx.addIssue({ code: "custom", path: ["mcp", "servers", i, "id"], message: `MCP 서버 id 중복: ${m.id}` });
      serverIds.add(m.id);
    });
    const toolNames = new Set<string>();
    s.tools.registered.forEach((t, i) => {
      if ((BUILTIN_TOOL_NAMES as readonly string[]).includes(t.name)) {
        ctx.addIssue({ code: "custom", path: ["tools", "registered", i, "name"], message: `내장 도구와 이름이 같습니다: ${t.name}` });
      }
      if (toolNames.has(t.name)) ctx.addIssue({ code: "custom", path: ["tools", "registered", i, "name"], message: `도구 이름 중복: ${t.name}` });
      if (t.name.includes(MCP_NAME_SEPARATOR)) {
        ctx.addIssue({ code: "custom", path: ["tools", "registered", i, "name"], message: "__ 는 MCP 도구 이름에 쓰므로 등록 도구 이름에 쓸 수 없습니다" });
      }
      toolNames.add(t.name);
      Object.entries(t.parameters).forEach(([name, p]) => {
        if (p.enum !== undefined && p.type !== "string") {
          ctx.addIssue({ code: "custom", path: ["tools", "registered", i, "parameters", name, "enum"], message: "enum 은 string 인자에만 씁니다" });
        }
      });
      if (t.run.kind === "command") {
        for (const arg of t.run.args) {
          for (const m of arg.matchAll(/\{([^{}]*)\}/g)) {
            const ref = m[1] ?? "";
            if (ref !== "projectRoot" && t.parameters[ref] === undefined) {
              ctx.addIssue({ code: "custom", path: ["tools", "registered", i, "run", "args"], message: `인자 틀의 {${ref}} 가 parameters 에 없습니다` });
            }
          }
        }
      }
    });
    const ids = new Set<string>();
    s.models.forEach((m, i) => {
      if (ids.has(m.id)) ctx.addIssue({ code: "custom", path: ["models", i, "id"], message: `모델 id 중복: ${m.id}` });
      ids.add(m.id);
      if (s.profiles[m.profile] === undefined) {
        ctx.addIssue({ code: "custom", path: ["models", i, "profile"], message: `없는 프로필: ${m.profile}` });
      }
    });
    if (s.routing.plan !== undefined && !ids.has(s.routing.plan)) {
      ctx.addIssue({ code: "custom", path: ["routing", "plan"], message: `models 에 없는 모델: ${s.routing.plan}` });
    }
    if (!ids.has(s.defaultModel)) {
      ctx.addIssue({ code: "custom", path: ["defaultModel"], message: `models 에 없는 모델: ${s.defaultModel}` });
    }
  });
export type Settings = z.infer<typeof SettingsSchema>;
