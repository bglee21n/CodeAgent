export type ParsedArgs =
  | { ok: true; values: Map<string, string>; flags: Set<string>; positionals: string[] }
  | { ok: false; error: string };

/**
 * --이름 값 형식과 값 없는 플래그만 받는 작은 파서.
 * allowed 에 없는 옵션, 값 없는 옵션은 오류다. flags 에 든 이름은 값을 받지 않는다.
 */
export function parseArgs(args: readonly string[], allowed: readonly string[], flags: readonly string[] = []): ParsedArgs {
  const values = new Map<string, string>();
  const seenFlags = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (!arg.startsWith("--")) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (flags.includes(name)) {
      seenFlags.add(name);
      continue;
    }
    if (!allowed.includes(name)) return { ok: false, error: `모르는 옵션: ${arg}` };
    const value = args[i + 1];
    if (value === undefined || value.startsWith("--")) return { ok: false, error: `${arg} 에 값이 필요합니다` };
    values.set(name, value);
    i++;
  }
  return { ok: true, values, flags: seenFlags, positionals };
}
