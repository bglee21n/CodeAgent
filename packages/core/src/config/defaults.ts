/**
 * 설정 파일이 없거나 일부만 있을 때 쓰는 기본값. 코드에 값을 흩지 않고 여기 한곳에 둔다.
 * 사용자 설정 파일이 같은 키를 주면 그 값이 이긴다(load.ts 의 mergeSettings).
 */
export const DEFAULT_SETTINGS = {
  version: 1,
  defaultModel: "local-gemma",
  models: [
    {
      id: "local-gemma",
      label: "개발 PC 로컬 Ollama",
      baseUrl: "http://localhost:11434/v1",
      model: "gemma4:e4b",
      profile: "gemma-small",
      external: false,
    },
  ],
  profiles: {
    "gemma-small": {
      description: "작은 개발용 모델: 단계를 잘게, 형식을 엄격히(PRD 5장)",
      contextBudget: 32768,
      maxSteps: 30,
      toolCallMode: "native",
      toolCallRetries: 2,
      agentsMdFileChars: 12000,
      agentsMdTotalChars: 24000,
      // Ollama OpenAI 호환 API 의 reasoning_effort (2026-12-08 gemma4:e4b 로 확인: none 이면 추론 없음)
      reasoning: {
        default: "off",
        levels: {
          off: { reasoning_effort: "none" },
          low: { reasoning_effort: "low" },
          medium: { reasoning_effort: "medium" },
          high: { reasoning_effort: "high" },
        },
      },
      keepReasoning: false,
      params: { temperature: 0.2 },
    },
    "qwen-large": {
      description: "최종 로컬 모델(qwen4-35b-a3b-fp8). 파라미터 이름은 반입 후 점검에서 확인한다.",
      contextBudget: 131072,
      maxSteps: 60,
      toolCallMode: "native",
      toolCallRetries: 1,
      agentsMdFileChars: 32000,
      agentsMdTotalChars: 96000,
      reasoning: {
        default: "medium",
        levels: {
          off: { reasoning_effort: "none" },
          low: { reasoning_effort: "low" },
          medium: { reasoning_effort: "medium" },
          high: { reasoning_effort: "high" },
        },
      },
      keepReasoning: false,
      params: {},
    },
    // 상용 공급자(5단계 M34) — 등록한 모델 연결이 고른다. 값은 공급자 문서·평가(M38)로 다시 맞춘다
    commercial: {
      description: "상용(OpenAI 호환 형식) 공급자: 큰 문맥, 도구 호출 그대로",
      contextBudget: 131072,
      maxSteps: 60,
      toolCallMode: "native",
      toolCallRetries: 1,
      agentsMdFileChars: 32000,
      agentsMdTotalChars: 96000,
      reasoning: {
        default: "medium",
        levels: {
          off: {},
          low: { reasoning_effort: "low" },
          medium: { reasoning_effort: "medium" },
          high: { reasoning_effort: "high" },
        },
      },
      keepReasoning: false,
      params: {},
    },
    "commercial-anthropic": {
      description: "상용(Anthropic Messages 형식) 공급자: 추론 강도 = thinking 예산 토큰",
      contextBudget: 131072,
      maxSteps: 60,
      toolCallMode: "native",
      toolCallRetries: 1,
      agentsMdFileChars: 32000,
      agentsMdTotalChars: 96000,
      reasoning: {
        default: "off",
        levels: {
          off: {},
          low: { thinking: { type: "enabled", budget_tokens: 2048 } },
          medium: { thinking: { type: "enabled", budget_tokens: 8192 } },
          high: { thinking: { type: "enabled", budget_tokens: 16384 } },
        },
      },
      keepReasoning: false,
      params: { max_tokens: 32000 },
    },
  },
  timeouts: { connectMs: 120_000, idleMs: 60_000, queueMs: 900_000, firstTokenMs: 300_000, totalMs: 600_000 },
  retry: { attempts: 3, baseDelayMs: 1_000, maxDelayMs: 8_000 },
  files: {
    ignore: [
      ".env",
      ".env.*",
      "*.pem",
      "*.key",
      "*.pfx",
      "*.p12",
      "*.jks",
      "*.keystore",
      "id_rsa*",
      "id_ed25519*",
      ".npmrc.local",
      "credentials*.json",
    ],
    searchExclude: ["node_modules/", "dist/", "build/", "target/", "out/", "vendor/", ".venv/", "__pycache__/", "*.min.js"],
    forbiddenNames: [".git", ".svn", ".agentignore"],
    maxReadLines: 2000,
    maxFileBytes: 2_000_000,
    maxSearchResults: 200,
    newFileEncoding: "utf8",
    newFileEol: "lf",
  },
  shell: {
    executable: "powershell.exe",
    defaultTimeoutMs: 300000,
    maxTimeoutMs: 1800000,
    maxOutputBytes: 60000,
    envAllow: [
      "SystemRoot", "SystemDrive", "windir", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP", "OS",
      "USERPROFILE", "USERNAME", "USERDOMAIN", "COMPUTERNAME", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA",
      "ProgramData", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles",
      "CommonProgramFiles(x86)", "CommonProgramW6432", "PUBLIC", "ALLUSERSPROFILE", "PROCESSOR_ARCHITECTURE",
      "PROCESSOR_IDENTIFIER", "NUMBER_OF_PROCESSORS", "PSModulePath", "JAVA_HOME", "MAVEN_HOME", "M2_HOME",
      "GRADLE_HOME", "GRADLE_USER_HOME", "NVM_HOME", "NVM_SYMLINK", "VIRTUAL_ENV", "CONDA_PREFIX", "LANG", "TZ",
    ],
    envSet: { GIT_PAGER: "cat", PAGER: "cat", GIT_TERMINAL_PROMPT: "0", NO_COLOR: "1" },
  },
  policy: {
    defaultMode: "approve",
    allowAuto: true,
    protectedFiles: ["AGENTS.md", ".vscode/**", ".gitattributes", ".gitmodules"],
  },
  checkpoint: {
    enabled: true,
    maxFileBytes: 10485760,
  },
  vcs: {
    lockRetries: 3,
    lockRetryDelayMs: 500,
    svnServerQueries: true,
  },
  commercial: {
    enabled: false,
    projects: [],
  },
  routing: {},
  agentsMd: {
    keepHeadings: ["수정 금지", "금지 명령"],
    ruleTriggers: ["앞으로", "항상", "언제나", "매번", "절대", "하지 마", "말 것", "규칙으로"],
    autoApplyAdditions: false,
  },
  tools: {
    registered: [],
    disabled: [],
  },
  mcp: {
    servers: [],
    disabled: [],
  },
  lsp: {
    diagnosticsAfterEdit: true,
    waitMs: 3000,
    maxItems: 30,
  },
  languages: {
    node: {
      detect: ["package.json"],
      verifyCommands: [
        { run: "npm test", ifPackageScript: "test" },
        // --no: 설치돼 있지 않으면 내려받지 않고 실패한다(검증 명령은 게이트를 거치지 않는다)
        { run: "npx --no eslint .", ifFiles: ["eslint.config.*", ".eslintrc*"] },
      ],
      protectedFiles: [
        "package.json",
        ".npmrc",
        "eslint.config.*",
        ".eslintrc*",
        "vitest.config.*",
        "jest.config.*",
        "vite.config.*",
        "webpack.config.*",
      ],
    },
    react: {
      // node 와 같은 package.json 에서 함께 잡힌다. 검증 명령은 node 와 같고(중복은 한 번만 돈다) 보호 파일을 더한다
      detect: ["package.json"],
      ifDependency: "react",
      verifyCommands: [
        { run: "npm test", ifPackageScript: "test" },
        { run: "npx --no eslint .", ifFiles: ["eslint.config.*", ".eslintrc*"] },
      ],
      protectedFiles: ["vite.config.*", "tsconfig*.json", "babel.config.*", ".babelrc*", "craco.config.*", "next.config.*"],
    },
    python: {
      detect: ["pyproject.toml", "setup.py", "requirements.txt"],
      verifyCommands: ["pytest", { run: "ruff check .", ifFiles: ["ruff.toml", ".ruff.toml"] }],
      protectedFiles: ["pyproject.toml", "setup.py", "setup.cfg", "conftest.py", "pytest.ini", "tox.ini", "noxfile.py"],
    },
    "java-maven": {
      detect: ["pom.xml"],
      verifyCommands: ["mvn -q test"],
      protectedFiles: ["pom.xml", "settings.xml", "mvnw", "mvnw.cmd", ".mvn/**"],
    },
    "java-gradle": {
      detect: ["build.gradle", "build.gradle.kts"],
      verifyCommands: ["gradle test"],
      protectedFiles: [
        "build.gradle",
        "build.gradle.kts",
        "settings.gradle",
        "settings.gradle.kts",
        "gradle.properties",
        "gradlew",
        "gradlew.bat",
        "gradle/**",
      ],
    },
    php: {
      detect: ["composer.json"],
      verifyCommands: [{ run: "vendor/bin/phpunit", ifFiles: ["vendor"] }],
      protectedFiles: ["composer.json", "phpunit.xml", "phpunit.xml.dist"],
    },
    nexacro: {
      detect: ["*.xprj"],
      verifyCommands: [],
      verifyCheckers: ["nexacro-lint"],
      protectedFiles: [],
    },
    html: {
      detect: ["index.html"],
      verifyCommands: [],
      protectedFiles: [],
    },
  },
} as const;
