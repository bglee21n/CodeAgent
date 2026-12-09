/**
 * codeagent mcp list · test (4단계 M26). 사용자 설정의 MCP 서버를 띄워 도구 목록과 등급을 보여 준다.
 * 도구는 부르지 않는다. 비밀값은 사용자 데이터 폴더의 보관소(DPAPI)에서 읽는다.
 */
import path from "node:path";
import { McpHub, SecretStore, SettingsError, agentDirs, loadSettings, secretsDir, settingsFile } from "@codeagent/core";
import { parseArgs } from "./args.js";
import type { CliIo } from "./io.js";

export const MCP_USAGE = "사용법: codeagent mcp list [--project <폴더>] | codeagent mcp test <서버 id> [--project <폴더>]";

export async function mcpCommand(args: readonly string[], io: CliIo): Promise<number> {
  const [sub, ...rest] = args;
  const parsed = parseArgs(rest, ["project"]);
  if ((sub !== "list" && sub !== "test") || !parsed.ok) {
    if (!parsed.ok) io.err(parsed.error);
    io.err(MCP_USAGE);
    return 2;
  }
  const only = sub === "test" ? parsed.positionals[0] : undefined;
  if ((sub === "test" && (only === undefined || parsed.positionals.length !== 1)) || (sub === "list" && parsed.positionals.length > 0)) {
    io.err(MCP_USAGE);
    return 2;
  }
  let settings;
  try {
    settings = loadSettings(settingsFile(agentDirs())).settings;
  } catch (error) {
    io.err(error instanceof SettingsError ? error.message : String(error));
    return 2;
  }
  if (only !== undefined) {
    const server = settings.mcp.servers.find((s) => s.id === only);
    if (server === undefined) {
      io.err(`사용자 설정에 MCP 서버 ${only} 이(가) 없습니다`);
      return 2;
    }
    settings = { ...settings, mcp: { servers: [server], disabled: [] } };
  }
  if (settings.mcp.servers.length === 0) {
    io.out("등록한 MCP 서버가 없습니다(사용자 설정 mcp.servers).");
    return 0;
  }
  const dirs = agentDirs();
  const store = new SecretStore(secretsDir(dirs));
  const hub = new McpHub({
    projectRoot: path.resolve(parsed.values.get("project") ?? process.cwd()),
    dataDir: dirs.dataDir,
    readSecret: (name) => store.get(name),
  });
  let failed = 0;
  try {
    const statuses = await hub.status(settings);
    for (const disabled of settings.mcp.disabled) io.out(`- ${disabled}: 꺼짐(mcp.disabled)`);
    for (const s of statuses) {
      if (!s.ok) {
        failed++;
        io.out(`- ${s.id}: 시작 실패`);
        for (const line of (s.error ?? "").split("\n")) io.out(`    ${line}`);
        continue;
      }
      io.out(`- ${s.id}: 도구 ${s.tools.length}개`);
      for (const t of s.tools) {
        const hint = t.readOnlyHint === true ? " (서버 신고: 읽기 전용 — 믿지 않음)" : "";
        io.out(`    ${t.fullName}  등급 ${t.grade}${hint}`);
      }
    }
  } finally {
    await hub.close();
  }
  return failed === 0 ? 0 : 1;
}
