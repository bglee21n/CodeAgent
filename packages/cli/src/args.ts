export type ParsedArgs = { ok: true; values: Map<string, string>; positionals: string[] } | { ok: false; error: string };

/** --이름 값 형식만 받는 작은 파서. allowed 에 없는 옵션이나 값 없는 옵션은 오류다. */
export function parseArgs(args: readonly string[], allowed: readonly string[]): ParsedArgs {
  const values = new Map<string, string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (!allowed.includes(name)) return { ok: false, error: `모르는 옵션: ${arg}` };
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) return { ok: false, error: `${arg} 에 값이 필요합니다` };
    values.set(name, value);
    i++;
  }
  return { ok: true, values, positionals };
}
