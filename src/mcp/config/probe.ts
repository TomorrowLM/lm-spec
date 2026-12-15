import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { assertVscodeProfile, displayPath, expandProbeGlob, expandTemplate, loadAgents, loadSupportedAgents, validProfileId } from '../../resources/agents/index.js';
import { parseJsonc } from './jsonc.js';
import { dshYamlOptions } from './dsh-yaml.js';
import { isFile } from '../../resources/fs.js';
import type { McpHit, ResourceProbe } from '../../resources/types.js';

type PlainObject = Record<string, unknown>;

export interface McpCandidate {
  file: string;
  host: string;
  display: string;
  format: 'json' | 'toml' | 'dsh-patch';
  container?: 'servers' | 'mcpServers';
  section?: string;
}

/**
 * MCP 配置文件位置。存在性判定只读这些文件里的服务名，
 * 不连接服务、不读取凭据，也不修改宿主配置。
 * 位置来自宿主清单 assets/agents.yaml，与 mcp config 的写入目标同源。
 */
export async function mcpConfigCandidates(root: string, environment: NodeJS.ProcessEnv = process.env, options: { copilotProfile?: string } = {}): Promise<McpCandidate[]> {
  const registry = await loadAgents(root, environment);
  const supported = await loadSupportedAgents();
  if (options.copilotProfile !== undefined) await assertVscodeProfile(root, options.copilotProfile, environment);
  const candidates: McpCandidate[] = [];
  const extra = environment.LM_SPEC_MCP_CONFIG;
  if (extra && options.copilotProfile === undefined) {
    const file = path.resolve(extra);
    candidates.push({ file, host: 'custom', display: extra, format: file.endsWith('.toml') ? 'toml' : file.endsWith('.yml') || file.endsWith('.yaml') ? 'dsh-patch' : 'json' });
  }
  const projectFallbacks = [...supported.projectFallbacks, ...registry.projectFallbacks];
  for (const fallback of options.copilotProfile === undefined ? projectFallbacks : []) {
    const file = expandTemplate(fallback.path, root, environment);
    candidates.push({ file, host: 'project', display: displayPath(file, root, environment), format: fallback.format, container: fallback.container });
  }
  const definitions = [...Object.values(supported.agents), ...Object.values(registry.agents)];
  for (const definition of definitions) {
    if (options.copilotProfile !== undefined && definition.id !== 'copilot') continue;
    if (definition.project) {
      const file = expandTemplate(definition.project, root, environment, definition.defaultProfile);
      candidates.push({ file, host: 'project', display: displayPath(file, root, environment), format: definition.format, container: definition.container, section: definition.tomlSection });
    }
    // 用户级位置带 profile 通配时展开扫描，覆盖全部 profile。
    let locations: { file: string; label: string }[] = [];
    if (options.copilotProfile !== undefined) {
      const profile = options.copilotProfile;
      if (profile !== 'default') validProfileId(profile);
      const template = profile === 'default' ? definition.shared : definition.profilePath;
      if (!template) throw new Error('宿主清单没有该 VS Code profile 配置位置');
      const file = expandTemplate(template, root, environment, profile);
      locations = [{ file, label: displayPath(file, root, environment) }];
    } else {
      const templates = [definition.shared && !definition.shared.includes('{profile}') ? definition.shared : undefined, definition.probeGlob ?? definition.shared].filter((item): item is string => Boolean(item));
      for (const template of templates) locations.push(...await expandProbeGlob(template, root, environment));
    }
    for (const found of locations) {
      candidates.push({ file: found.file, host: definition.id, display: found.label, format: definition.format, container: definition.container, section: definition.tomlSection });
    }
  }
  const seen = new Set<string>();
  return candidates.filter((item) => {
    const key = path.resolve(item.file);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 从 DSH patch 取已配置的 serverName：既看 insert 列表，也看直接的插件条目。 */
export function dshServerNames(raw: string): string[] {
  try {
    const parsed = parse(raw, dshYamlOptions);
    if (!Array.isArray(parsed)) return [];
    const names: string[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const list = Array.isArray((item as PlainObject).insert) ? (item as PlainObject).insert as unknown[] : [item];
      for (const candidate of list) {
        if (!candidate || typeof candidate !== 'object') continue;
        const config = (candidate as PlainObject).config;
        if (config && typeof config === 'object' && typeof (config as PlainObject).serverName === 'string') names.push((config as PlainObject).serverName as string);
      }
    }
    return names;
  } catch {
    return [];
  }
}

/** 同一服务可能以原名或 `<服务名>__<工具名>` 别名出现在宿主配置中。 */
export function mcpServerNameMatches(existing: string, requested: string): boolean {
  return existing === requested || existing.startsWith(`${requested}__`) || requested.startsWith(`${existing}__`);
}

/** 从 JSON 配置取服务名：容器键由宿主清单指定，未指定时两种都认。mcp.json 允许注释。 */
function jsonServerNames(raw: string, container?: 'servers' | 'mcpServers'): string[] {
  const parsed = parseJsonc(raw);
  if (!parsed) return [];
  const value = (container ? parsed[container] : (parsed.servers ?? parsed.mcpServers)) as Record<string, unknown> | undefined;
  return value && typeof value === 'object' ? Object.keys(value) : [];
}

/** 解析单行 TOML 点分键；只接收可安全识别的裸键和普通引号键。 */
function tomlKeyPath(text: string): string[] {
  const parts: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    while (/\s/.test(text[pos] ?? '')) pos++;
    const quote = text[pos];
    if (quote === '"' || quote === "'") {
      const start = pos++;
      while (pos < text.length && text[pos] !== quote) {
        if (quote === '"' && text[pos] === '\\') pos++;
        pos++;
      }
      if (text[pos] !== quote) throw new Error('无法安全识别 TOML 引号键');
      const literal = text.slice(start, ++pos);
      try { parts.push(quote === '"' ? JSON.parse(literal) : literal.slice(1, -1)); }
      catch { throw new Error('无法安全识别 TOML 引号键'); }
    } else {
      const match = /^[A-Za-z0-9_-]+/.exec(text.slice(pos));
      if (!match) throw new Error('无法安全识别 TOML 键');
      parts.push(match[0]);
      pos += match[0].length;
    }
    while (/\s/.test(text[pos] ?? '')) pos++;
    if (pos === text.length) break;
    if (text[pos++] !== '.') throw new Error('无法安全识别 TOML 点分键');
    if (pos === text.length) throw new Error('无法安全识别 TOML 点分键');
  }
  if (!parts.length) throw new Error('无法安全识别空 TOML 键');
  return parts;
}

/** 去掉引号之外的行尾注释，不改变引号中的 #。 */
function tomlWithoutComment(line: string): string {
  let quote = '';
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (quote) {
      if (quote === '"' && char === '\\') { index++; continue; }
      if (char === quote) quote = '';
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '#') return line.slice(0, index);
  }
  return line;
}

/** 仅供只读探测：屏蔽多行字符串，避免其中的假表头被当成配置。 */
function maskTomlMultilineStrings(raw: string): string {
  const result = raw.split('');
  let quote = '';
  let multiline = '';
  let comment = false;
  for (let i = 0; i < raw.length; i++) {
    const char = raw[i];
    if (comment) { if (char === '\n') comment = false; continue; }
    if (multiline) {
      if (multiline === '"""' && char === '\\') {
        result[i] = ' ';
        if (i + 1 < raw.length && raw[i + 1] !== '\n' && raw[i + 1] !== '\r') result[++i] = ' ';
        continue;
      }
      if (raw.startsWith(multiline, i)) {
        result[i++] = ' '; result[i++] = ' '; result[i] = ' ';
        multiline = '';
      } else if (char !== '\n' && char !== '\r') result[i] = ' ';
      continue;
    }
    if (quote) {
      if (quote === '"' && char === '\\') i++;
      else if (char === quote) quote = '';
      continue;
    }
    if (char === '#') { comment = true; continue; }
    if ((char === '"' || char === "'") && raw.slice(i, i + 3) === char.repeat(3)) {
      multiline = char.repeat(3);
      // 起始三引号变成空字符串，后续正文按字符位置屏蔽。
      result[i++] = char; result[i++] = char; result[i] = ' ';
    } else if (char === '"' || char === "'") quote = char;
  }
  if (multiline) throw new Error('无法安全识别未闭合的 TOML 多行字符串');
  return result.join('');
}

/** 将只读探测时的跨行数组和表值折叠，保留键，避免正文误识别为表头。 */
function collapseTomlMultilineValues(raw: string): string {
  const lines = raw.split(/\r?\n/);
  const result: string[] = [];
  const stack: string[] = [];
  const scan = (text: string): void => {
    let quote = '';
    for (let index = 0; index < text.length; index++) {
      const char = text[index];
      if (quote) {
        if (quote === '"' && char === '\\') index++;
        else if (char === quote) quote = '';
      } else if (char === '"' || char === "'") quote = char;
      else if (char === '#') break;
      else if (char === '[' || char === '{') stack.push(char);
      else if (char === ']' || char === '}') {
        if (stack.pop() !== (char === ']' ? '[' : '{')) throw new Error('无法安全识别 TOML 数组或内联表');
      }
    }
    if (quote) throw new Error('无法安全识别未闭合的 TOML 字符串');
  };
  for (const line of lines) {
    if (stack.length) { scan(line); result.push(''); continue; }
    const clean = tomlWithoutComment(line);
    let quote = '';
    let equals = -1;
    for (let i = 0; i < clean.length; i++) {
      const char = clean[i];
      if (quote) { if (quote === '"' && char === '\\') i++; else if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '=') { equals = i; break; }
    }
    const value = equals < 0 ? '' : clean.slice(equals + 1).trim();
    if (value.startsWith('[') || value.startsWith('{')) {
      scan(value);
      if (stack.length) { result.push(`${clean.slice(0, equals + 1)} ${value[0] === '[' ? '[]' : '{}'}`); continue; }
    }
    result.push(line);
  }
  if (stack.length) throw new Error('无法安全识别未闭合的 TOML 数组或内联表');
  return result.join('\n');
}

/** 保守解析相关服务名；无法安全确认的 TOML 写入必须停止。 */
export function tomlServerNames(raw: string, section: string, strict = true): string[] {
  const prefix = tomlKeyPath(section);
  const names = new Set<string>();
  let current: string[] = [];
  const belongs = (key: string[]) => prefix.every((part, index) => key[index] === part);
  const input = strict ? raw : collapseTomlMultilineValues(maskTomlMultilineStrings(raw));
  for (const rawLine of input.split(/\r?\n/)) {
    const line = tomlWithoutComment(rawLine).trim();
    if (!line) continue;
    if (line.includes('"""') || line.includes("'''")) throw new Error('无法安全识别含多行字符串的 TOML 配置，请手动配置 MCP');
    if (line.startsWith('[')) {
      const array = line.startsWith('[[');
      const closing = array ? ']]' : ']';
      if (!line.endsWith(closing)) throw new Error('无法安全识别 TOML 表头，请手动配置 MCP');
      current = tomlKeyPath(line.slice(array ? 2 : 1, -closing.length).trim());
      if (belongs(current)) {
        if (array) throw new Error('不支持将 MCP 写入 TOML 数组表');
        if (current.length > prefix.length) names.add(current[prefix.length]);
      }
      continue;
    }
    // 键名中的 = 可能在引号里，跳过它再寻找赋值符。
    let quote = '';
    let equals = -1;
    for (let i = 0; i < line.length; i++) {
      const char = line[i];
      if (quote) { if (quote === '"' && char === '\\') i++; else if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '=') { equals = i; break; }
    }
    if (equals < 0) throw new Error('无法安全识别多行或无效的 TOML 配置，请手动配置 MCP');
    const key = [...current, ...tomlKeyPath(line.slice(0, equals).trim())];
    const value = line.slice(equals + 1).trim();
    if ((value.startsWith('[') && !value.endsWith(']')) || (value.startsWith('{') && !value.endsWith('}'))) {
      throw new Error('不支持自动写入含多行数组或内联表的 TOML 配置');
    }
    if (belongs(key)) {
      if (key.length === prefix.length) throw new Error('无法安全修改以值或内联表定义的 MCP 配置，请手动配置');
      names.add(key[prefix.length]);
    }
  }
  return [...names];
}

export async function findMcp(root: string, name: string, searched: ResourceProbe['searched'], options: { copilotProfile?: string }): Promise<McpHit[]> {
  const hits: McpHit[] = [];
  const uncertain: string[] = [];
  const candidates = await mcpConfigCandidates(root, process.env, options);
  for (const candidate of candidates) {
    if (!(await isFile(candidate.file))) {
      searched.push({ kind: 'mcp', location: candidate.display, exists: false });
      continue;
    }
    let raw = '';
    try {
      raw = await readFile(candidate.file, 'utf8');
    } catch {
      searched.push({ kind: 'mcp', location: candidate.display, exists: false });
      continue;
    }
    let names: string[];
    try {
      names = candidate.format === 'toml'
        ? tomlServerNames(raw, candidate.section ?? 'mcp_servers', false)
        : candidate.format === 'dsh-patch'
          ? dshServerNames(raw)
          : jsonServerNames(raw, candidate.container);
    } catch {
      searched.push({ kind: 'mcp', location: `${candidate.display}（无法安全解析）`, exists: false });
      uncertain.push(candidate.display);
      continue;
    }
    const present = names.some(candidate => mcpServerNameMatches(candidate, name));
    searched.push({ kind: 'mcp', location: `${candidate.display} → ${name}`, exists: present });
    if (present) hits.push({ name, file: candidate.file, display: candidate.display, host: candidate.host });
  }
  if (!hits.length && uncertain.length) {
    throw new Error(`无法确认 MCP ${name} 是否存在：${uncertain.join('、')} 无法安全解析，请检查配置后重试`);
  }
  return hits;
}

