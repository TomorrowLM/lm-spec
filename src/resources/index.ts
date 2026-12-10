import { readFile, readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { assertVscodeProfile, displayPath, expandProbeGlob, expandTemplate, loadAgents, validProfileId } from './agents.js';
import { parseJsonc } from './jsonc.js';
import { dshYamlOptions } from './dsh-yaml.js';

type PlainObject = Record<string, unknown>;

export type ResourceKind = 'skill' | 'mcp';
export type SkillScope = 'project' | 'shared';

export interface SkillHit {
  name: string;
  scope: SkillScope;
  /** SKILL.md 的绝对路径，存在即视为该技能可用。 */
  file: string;
  /** 相对工作区或用户目录的展示路径，便于提示用户。 */
  display: string;
}

export interface McpHit {
  name: string;
  /** 配置文件绝对路径。 */
  file: string;
  display: string;
  /** 宿主标识：codex / vscode / project。 */
  host: string;
}

export interface ResourceProbe {
  skills: { name: string; found: SkillHit[]; missing: boolean }[];
  mcps: { name: string; found: McpHit[]; missing: boolean }[];
  /** 实际检查过的位置，供 doctor 与提示展示，避免用户不知道去哪找。 */
  searched: { kind: ResourceKind; location: string; exists: boolean }[];
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

async function isDirectory(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** 公共技能目录：用户级 .agents/skills，可用 LM_SPEC_SHARED_SKILLS 覆盖。 */
export function sharedSkillsRoot(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.LM_SPEC_SHARED_SKILLS || path.join(homedir(), '.agents', 'skills');
}

export function projectSkillsRoot(root: string): string {
  return path.join(root, '.agents', 'skills');
}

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
  if (options.copilotProfile !== undefined) await assertVscodeProfile(root, options.copilotProfile, environment);
  const candidates: McpCandidate[] = [];
  const extra = environment.LM_SPEC_MCP_CONFIG;
  if (extra && options.copilotProfile === undefined) {
    const file = path.resolve(extra);
    candidates.push({ file, host: 'custom', display: extra, format: file.endsWith('.toml') ? 'toml' : file.endsWith('.yml') || file.endsWith('.yaml') ? 'dsh-patch' : 'json' });
  }
  for (const fallback of options.copilotProfile === undefined ? registry.projectFallbacks : []) {
    const file = expandTemplate(fallback.path, root, environment);
    candidates.push({ file, host: 'project', display: displayPath(file, root, environment), format: fallback.format, container: fallback.container });
  }
  for (const definition of Object.values(registry.agents)) {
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
function dshServerNames(raw: string): string[] {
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

async function findSkill(root: string, name: string, searched: ResourceProbe['searched']): Promise<SkillHit[]> {
  const hits: SkillHit[] = [];
  const locations: { scope: SkillScope; dir: string; display: string }[] = [
    { scope: 'project', dir: projectSkillsRoot(root), display: '.agents/skills' },
    { scope: 'shared', dir: sharedSkillsRoot(), display: sharedSkillsRoot() },
  ];
  for (const location of locations) {
    const file = path.join(location.dir, name, 'SKILL.md');
    const present = await isFile(file);
    searched.push({ kind: 'skill', location: `${location.display}/${name}/SKILL.md`, exists: present });
    if (present) hits.push({ name, scope: location.scope, file, display: `${location.display}/${name}/SKILL.md` });
  }
  return hits;
}

async function findMcp(root: string, name: string, searched: ResourceProbe['searched'], options: { copilotProfile?: string }): Promise<McpHit[]> {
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
    const present = names.includes(name);
    searched.push({ kind: 'mcp', location: `${candidate.display} → ${name}`, exists: present });
    if (present) hits.push({ name, file: candidate.file, display: candidate.display, host: candidate.host });
  }
  if (!hits.length && uncertain.length) {
    throw new Error(`无法确认 MCP ${name} 是否存在：${uncertain.join('、')} 无法安全解析，请检查配置后重试`);
  }
  return hits;
}

/** 探测给定技能与 MCP 是否真实存在；同名资源在多个位置命中时全部返回。 */
export async function probeResources(root: string, skills: string[], mcps: string[], options: { copilotProfile?: string; mcpMode?: 'gateway' | 'local' } = {}): Promise<ResourceProbe> {
  const searched: ResourceProbe['searched'] = [];
  const skillResults = [];
  for (const name of [...new Set(skills)]) {
    const found = await findSkill(root, name, searched);
    skillResults.push({ name, found, missing: found.length === 0 });
  }
  // MCP 接入模式：local（默认）按宿主配置探测服务名；gateway 模式下清单可代理的服务视为可接入。
  // 显式传 mcpMode 时以传入值为准（init 尚未写盘）；未传时读项目合并配置。
  let proxyable = new Set<string>();
  const effectiveMode = options.mcpMode ?? await (async () => {
    try {
      const { readLayered } = await import('../config/index.js');
      const merged = await readLayered(root);
      return (merged.config.resources as PlainObject | undefined)?.mcpMode as string | undefined;
    } catch { return undefined; }
  })();
  if (effectiveMode === 'gateway') {
    try {
      const { loadCatalog } = await import('./catalog.js');
      const catalog = await loadCatalog(root);
      proxyable = new Set(Object.values(catalog.mcps).filter(entry => entry.proxy).map(entry => entry.name));
    } catch { /* 清单不可用时退回宿主配置探测 */ }
  }
  const mcpResults = [];
  for (const name of [...new Set(mcps)]) {
    if (proxyable.has(name)) {
      searched.push({ kind: 'mcp', location: `lm-spec 聚合网关（清单已登记 ${name}，凭据状态见 lm-spec credentials list）`, exists: true });
      mcpResults.push({ name, found: [{ name, file: 'lm-spec-gateway', display: 'lm-spec 聚合网关', host: 'lm-spec' }], missing: false });
      continue;
    }
    const found = await findMcp(root, name, searched, options);
    mcpResults.push({ name, found, missing: found.length === 0 });
  }
  return { skills: skillResults, mcps: mcpResults, searched };
}

/** 列出公共目录里可复制的技能，供缺失时提示"可从本地公共目录安装"。 */
export async function listSharedSkills(): Promise<string[]> {
  const dir = sharedSkillsRoot();
  if (!(await isDirectory(dir))) return [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await isFile(path.join(dir, entry.name, 'SKILL.md'))) names.push(entry.name);
    }
    return names.sort();
  } catch {
    return [];
  }
}

/** 技能目录里不参与复制的系统垃圾文件。 */
const IGNORED_SKILL_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** 递归收集目录内文件；跳过符号链接，避免复制到工作区之外的内容。 */
async function walkFiles(directory: string, prefix: string, files: SkillSourceFile[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (IGNORED_SKILL_FILES.has(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) { await walkFiles(absolute, relative, files); continue; }
    if (!entry.isFile()) continue;
    files.push({ relative, content: await readFile(absolute, 'utf8') });
  }
}

/**
 * 读取一个技能目录的全部文件，返回相对目标目录的正斜杠路径与内容。
 * 只读不写，供 init 生成待创建文件清单；已存在的目标由调用方跳过。
 */
export interface SkillSourceFile {
  /** 相对技能目录的正斜杠路径，例如 SKILL.md 或 scripts/run.mjs。 */
  relative: string;
  content: string;
}

export async function copySkillFiles(sourceDir: string): Promise<SkillSourceFile[]> {
  const files: SkillSourceFile[] = [];
  await walkFiles(sourceDir, '', files);
  return files;
}

/** 已知的技能来源仓库；目录布局为 <技能名>/SKILL.md，嵌套技能按子路径查找。 */
export interface SkillSource {
  id: string;
  url: string;
  display: string;
}

export function skillSources(environment: NodeJS.ProcessEnv = process.env): SkillSource[] {
  const sources: SkillSource[] = [
    { id: 'lm-skill', url: 'https://github.com/TomorrowLM/lm-skill.git', display: 'TomorrowLM/lm-skill' },
  ];
  const extra = environment.LM_SPEC_SKILL_SOURCE;
  if (extra) sources.unshift({ id: 'custom', url: extra, display: extra });
  return sources;
}

/** 在已取得的来源仓库工作树里定位技能目录：先查顶层，再查一层子目录。 */
export async function locateSkillInSource(checkout: string, name: string): Promise<string | null> {
  const direct = path.join(checkout, name);
  if (await isFile(path.join(direct, 'SKILL.md'))) return direct;
  let entries;
  try {
    entries = await readdir(checkout, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const nested = path.join(checkout, entry.name, name);
    if (await isFile(path.join(nested, 'SKILL.md'))) return nested;
  }
  return null;
}
