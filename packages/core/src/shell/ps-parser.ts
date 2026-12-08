import { spawn } from "node:child_process";

/**
 * PowerShell 명령을 PowerShell 자신의 파서(System.Management.Automation.Language.Parser)로 읽어
 * 판정에 필요한 모양만 돌려준다. 명령은 실행하지 않는다(ParseInput 은 구문 분석뿐이다).
 */

/** 인자 값. 상수가 아니면(변수·하위 식·스크립트 블록 등) dynamic */
export type ArgValue = { kind: "const"; value: string } | { kind: "dynamic"; text: string };

export type CommandElement =
  | { kind: "param"; name: string; arg?: ArgValue }
  | { kind: "value"; value: ArgValue };

export type PipelineElement =
  | {
      kind: "command";
      /** "" | "&" | "." */
      invocation: string;
      elements: CommandElement[];
      fileRedirections: number;
      mergeRedirections: number;
    }
  | { kind: "other"; type: string; text: string };

export type Statement =
  | { kind: "pipeline"; background: boolean; elements: PipelineElement[] }
  | { kind: "other"; type: string; text: string };

export interface ParsedCommand {
  source: string;
  errors: string[];
  /** param·begin·process 블록이 있으면 true(판정하지 않는다) */
  hasBlocks: boolean;
  statements: Statement[];
}

/** 파서 스크립트. 입력은 환경변수(base64 UTF-8), 출력은 base64 UTF-8 JSON 한 줄 */
const PARSE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$L = 'System.Management.Automation.Language'
$src = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($env:CODEAGENT_PS_INPUT))
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseInput($src, [ref]$tokens, [ref]$errs)
function V($e) {
  if ($e -is [System.Management.Automation.Language.StringConstantExpressionAst]) { return @{ kind = 'const'; value = [string]$e.Value } }
  if ($e -is [System.Management.Automation.Language.ExpandableStringExpressionAst] -and $e.NestedExpressions.Count -eq 0) { return @{ kind = 'const'; value = [string]$e.Value } }
  if ($e -is [System.Management.Automation.Language.ConstantExpressionAst]) { return @{ kind = 'const'; value = [string]$e.Value } }
  return @{ kind = 'dynamic'; text = $e.Extent.Text }
}
$statements = New-Object System.Collections.ArrayList
if ($null -ne $ast.EndBlock) {
  foreach ($s in $ast.EndBlock.Statements) {
    if ($s -is [System.Management.Automation.Language.PipelineAst]) {
      $bg = $false
      if ($s.PSObject.Properties['Background']) { $bg = [bool]$s.Background }
      $els = New-Object System.Collections.ArrayList
      foreach ($p in $s.PipelineElements) {
        if ($p -is [System.Management.Automation.Language.CommandAst]) {
          $ces = New-Object System.Collections.ArrayList
          foreach ($c in $p.CommandElements) {
            if ($c -is [System.Management.Automation.Language.CommandParameterAst]) {
              $h = @{ kind = 'param'; name = [string]$c.ParameterName }
              if ($null -ne $c.Argument) { $h.arg = (V $c.Argument) }
              [void]$ces.Add($h)
            } else {
              [void]$ces.Add(@{ kind = 'value'; value = (V $c) })
            }
          }
          $file = 0; $merge = 0
          foreach ($r in $p.Redirections) {
            if ($r -is [System.Management.Automation.Language.MergingRedirectionAst]) { $merge++ } else { $file++ }
          }
          $inv = switch ([string]$p.InvocationOperator) { 'Ampersand' { '&' } 'Dot' { '.' } default { '' } }
          [void]$els.Add(@{ kind = 'command'; invocation = $inv; elements = $ces.ToArray(); fileRedirections = $file; mergeRedirections = $merge })
        } else {
          [void]$els.Add(@{ kind = 'other'; type = $p.GetType().Name; text = $p.Extent.Text })
        }
      }
      [void]$statements.Add(@{ kind = 'pipeline'; background = $bg; elements = $els.ToArray() })
    } else {
      [void]$statements.Add(@{ kind = 'other'; type = $s.GetType().Name; text = $s.Extent.Text })
    }
  }
}
$errors = New-Object System.Collections.ArrayList
foreach ($e in $errs) { [void]$errors.Add([string]$e.Message) }
$hasBlocks = ($null -ne $ast.ParamBlock) -or ($null -ne $ast.BeginBlock) -or ($null -ne $ast.ProcessBlock) -or ($null -ne $ast.DynamicParamBlock)
$out = @{ errors = $errors.ToArray(); hasBlocks = $hasBlocks; statements = $statements.ToArray() } | ConvertTo-Json -Depth 20 -Compress
[Console]::Out.Write([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($out)))
`;

export class ParserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ParserError";
  }
}

export interface CommandParser {
  parse(command: string, signal?: AbortSignal): Promise<ParsedCommand>;
}

/** powershell.exe 를 한 번 띄워 한 명령을 파싱한다. 같은 명령은 캐시한다. */
export class PowerShellParser implements CommandParser {
  private readonly cache = new Map<string, ParsedCommand>();

  constructor(
    private readonly executable = "powershell.exe",
    private readonly timeoutMs = 30000,
    private readonly cacheSize = 200,
  ) {}

  async parse(command: string, signal?: AbortSignal): Promise<ParsedCommand> {
    const cached = this.cache.get(command);
    if (cached !== undefined) return cached;
    const raw = await this.invoke(command, signal);
    const parsed = normalize(command, raw);
    if (this.cache.size >= this.cacheSize) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.set(command, parsed);
    return parsed;
  }

  private invoke(command: string, signal?: AbortSignal): Promise<unknown> {
    const encoded = Buffer.from(PARSE_SCRIPT, "utf16le").toString("base64");
    return new Promise((resolve, reject) => {
      const child = spawn(this.executable, ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded], {
        env: { ...minimalEnv(), CODEAGENT_PS_INPUT: Buffer.from(command, "utf8").toString("base64") },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        signal,
        timeout: this.timeoutMs,
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      child.stdout.on("data", (b: Buffer) => out.push(b));
      child.stderr.on("data", (b: Buffer) => err.push(b));
      child.on("error", (e) => reject(new ParserError(`PowerShell 파서를 실행하지 못했습니다: ${e.message}`)));
      child.on("close", (code) => {
        const text = Buffer.concat(out).toString("ascii").trim();
        if (code !== 0 || text === "") {
          reject(new ParserError(`PowerShell 파서 실패(종료 ${String(code)}): ${Buffer.concat(err).toString("utf8").slice(0, 500)}`));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.from(text, "base64").toString("utf8")));
        } catch (e) {
          reject(new ParserError(`PowerShell 파서 출력을 읽지 못했습니다: ${(e as Error).message}`));
        }
      });
    });
  }
}

/** 파서 프로세스에 넘길 최소 환경(모듈 경로·시스템 폴더만) */
function minimalEnv(): Record<string, string> {
  const keep = ["SystemRoot", "SystemDrive", "windir", "PATH", "PATHEXT", "TEMP", "TMP", "USERPROFILE", "PSModulePath"];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && keep.some((name) => name.toLowerCase() === k.toLowerCase())) env[k] = v;
  }
  return env;
}

/** ConvertTo-Json 의 모양(빈 배열·단일 값)을 고르게 맞춘다. */
function normalize(source: string, raw: unknown): ParsedCommand {
  const r = raw as { errors?: unknown; hasBlocks?: unknown; statements?: unknown };
  return {
    source,
    errors: arr(r.errors).map(String),
    hasBlocks: r.hasBlocks === true,
    statements: arr(r.statements) as Statement[],
  };
}

function arr(value: unknown): unknown[] {
  if (value === undefined || value === null) return [];
  return Array.isArray(value) ? value : [value];
}
