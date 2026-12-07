export interface ParsedArgs {
  positional: string[];
  flags: Record<string, string | boolean>;
}

export function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  for (let index = 0; index < argv.length; index++) {
    const item = argv[index];
    if (!item.startsWith('--')) { positional.push(item); continue; }
    const body = item.slice(2);
    const equals = body.indexOf('=');
    if (equals >= 0) { flags[body.slice(0, equals)] = body.slice(equals + 1); continue; }
    const next = argv[index + 1];
    if (next !== undefined && !next.startsWith('--')) { flags[body] = next; index++; }
    else flags[body] = true;
  }
  return { positional, flags };
}

export function flagValue(flags: Record<string, string | boolean>, name: string): string | undefined {
  const value = flags[name];
  if (value === undefined || value === true || value === false) return undefined;
  return value;
}

export function hasFlag(flags: Record<string, string | boolean>, name: string): boolean {
  return flags[name] !== undefined && flags[name] !== false;
}

export function requireValue(flags: Record<string, string | boolean>, name: string, command: string): string {
  const value = flagValue(flags, name);
  if (value === undefined) throw new Error(`${command} 需要 --${name} <值>`);
  return value;
}

export function workspaceRoot(flags: Record<string, string | boolean>): string {
  return flagValue(flags, 'cwd') ?? process.cwd();
}
