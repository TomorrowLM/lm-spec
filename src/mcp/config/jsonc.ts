/**
 * 读取允许注释的 JSON（VS Code 的 mcp.json 就是这种）。
 * 只用于取服务名等只读判断，不改动原文本。
 */
export function stripJsonComments(raw: string): string {
  let out = '';
  let inString = false;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (inString) {
      out += char;
      if (char === '\\') { out += raw[index + 1] ?? ''; index++; continue; }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; out += char; continue; }
    if (char === '/' && raw[index + 1] === '/') { while (index < raw.length && raw[index] !== '\n') index++; out += '\n'; continue; }
    if (char === '/' && raw[index + 1] === '*') {
      index += 2;
      while (index < raw.length && !(raw[index] === '*' && raw[index + 1] === '/')) index++;
      index++;
      continue;
    }
    out += char;
  }
  return out;
}

/** 解析允许注释与尾随逗号的 JSON；失败时返回 null，由调用方按「读不到」处理。 */
export function parseJsonc(raw: string): Record<string, unknown> | null {
  const stripped = stripJsonComments(raw).replace(/,(\s*[}\]])/g, '$1');
  try {
    const parsed = JSON.parse(stripped) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}
