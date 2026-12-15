import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { packageRoot, projectPath, validName, type PlainObject } from '../../project/config/index.js';
import { parse, parseDocument, stringify } from 'yaml';
import { agentDefinition, assertVscodeProfile, displayPath, expandTemplate, loadAgents, validProfileId, vscodeProfiles, type AgentRegistry } from '../../resources/agents/index.js';
import { loadCatalog, type CatalogMcp, type ResourceCatalog } from '../../resources/catalog/index.js';
import { parseJsonc, stripJsonComments } from './jsonc.js';
import { dshServerNames, mcpConfigCandidates, mcpServerNameMatches, tomlServerNames, type McpCandidate } from './probe.js';
import { dshYamlOptions } from './dsh-yaml.js';

/** 宿主 id 由 assets/agents.yaml 登记，不在代码里写死。 */
export type McpAgent = string;
export type McpScope = 'project' | 'shared';

function isRecord(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export interface McpConfigTarget {
  agent: McpAgent;
  scope: McpScope;
  /** 目标配置文件绝对路径。 */
  file: string;
  display: string;
  format: 'json' | 'toml' | 'dsh-patch';
  /** JSON 里承载服务的顶层键：VS Code 用 servers，其余客户端用 mcpServers。 */
  container?: 'servers' | 'mcpServers';
  /** dsh 的 profile 名，决定写哪个 profile 的 patch 文件。 */
  profile?: string;
  /** TOML 段前缀与 DSH 插件名，来自宿主清单。 */
  tomlSection?: string;
  plugin?: string;
}

export interface McpConfigPreview {
  name: string;
  target: McpConfigTarget;
  /** 清单登记的来源性质，决定能否给出可直接写入的配置。 */
  kind: CatalogMcp['kind'];
  /** 拟写入的服务配置；无法确定时为 null，此时只能给出人工指引。 */
  entry: PlainObject | null;
  /** 写入后的完整文件内容；entry 为 null 或已存在时为 null。 */
  content: string | null;
  /** 目标文件当前内容，用于应用前校验未被改动。 */
  baseline: string | null;
  alreadyConfigured: boolean;
  warnings: string[];
  /** 无法自动写入时的原因与人工步骤。 */
  manual: string | null;
  hash: string;
}

export interface McpConfigApplyResult {
  name: string;
  file: string;
  created: boolean;
  bytes: number;
}

/**
 * 按 agent 与 scope 定位配置文件，位置与写法全部来自宿主清单。
 * project 一律落在工作区内；shared 落在该宿主自己的用户级位置。
 */
export function resolveTarget(
  registry: AgentRegistry,
  root: string,
  agent: McpAgent,
  scope: McpScope,
  environment: NodeJS.ProcessEnv = process.env,
  profile?: string,
): McpConfigTarget {
  if (scope !== 'project' && scope !== 'shared') throw new Error("--scope 只能是 'project' 或 'shared'");
  const definition = agentDefinition(registry, agent);
  const template = scope === 'project' ? definition.project : profile && profile !== 'default' && definition.profilePath ? definition.profilePath : definition.shared;
  if (!template) {
    const other = scope === 'project' ? 'shared' : 'project';
    const hint = definition.format === 'dsh-patch' ? '，并用 --profile 指定 profile' : '';
    throw new Error(`${definition.display} 没有${scope === 'project' ? '项目级' : '用户级'} MCP 配置位置；请改用 --scope ${other}${hint}，或换其他 --agent`);
  }
  const usesProfile = template.includes('{profile}');
  const chosenProfile = profile ?? definition.defaultProfile;
  if (usesProfile) {
    if (!chosenProfile) throw new Error(`${definition.display} 需要 --profile 指定 profile`);
    if (definition.profilePath && template === definition.profilePath) validProfileId(chosenProfile);
    else validName(chosenProfile, 'profile 名称');
  }
  const file = expandTemplate(template, root, environment, chosenProfile);
  return {
    agent,
    scope,
    file,
    display: displayPath(file, root, environment),
    format: definition.format,
    ...(definition.container ? { container: definition.container } : {}),
    ...(usesProfile ? { profile: chosenProfile } : {}),
    ...(definition.tomlSection ? { tomlSection: definition.tomlSection } : {}),
    ...(definition.plugin ? { plugin: definition.plugin } : {}),
  };
}

/** 兼容既有调用：先读宿主清单再定位目标。 */
export async function mcpConfigTarget(root: string, agent: McpAgent, scope: McpScope, environment: NodeJS.ProcessEnv = process.env, profile?: string): Promise<McpConfigTarget> {
  const registry = await loadAgents(root, environment);
  return resolveTarget(registry, root, agent, scope, environment, profile);
}

/** 用户级 Copilot 配置按本机所有 VS Code profiles 展开；其他宿主保持单目标。 */
export async function expandMcpConfigTargets(
  root: string,
  target: { agent: McpAgent; scope: McpScope; profile?: string },
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ agent: McpAgent; scope: McpScope; profile?: string }[]> {
  if (target.agent !== 'copilot' || target.scope !== 'shared') return [target];
  const profiles = await vscodeProfiles(root, environment);
  return profiles.map(profile => ({ ...target, profile: profile.id }));
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

async function readOptional(file: string): Promise<string | null> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

/** 宿主统一只配一条 lm-spec 聚合网关；单独写某个服务的旧入口保留给显式 mcp config <name>。 */
export const GATEWAY_SERVER_NAME = 'lm-spec';

/** 网关服务条目：用当前 Node 与安装位置启动，宿主无需知道包安装在哪。 */
export function gatewayEntry(): PlainObject {
  return { type: 'stdio', command: process.execPath, args: [path.join(packageRoot, 'bin', 'lm-spec.js'), 'mcp', 'serve'] };
}

/** 只有来源明确的服务才能生成配置：npm 包给 stdio 命令，http 服务给地址。 */
function entryFor(entry: CatalogMcp): { entry: PlainObject | null; manual: string | null } {
  if (entry.requiresAuth) {
    return { entry: null, manual: `MCP ${entry.name} 需要访问凭据，lm-spec 不代填也不保存凭据。请自行取得凭据后把该服务加入宿主配置${entry.url ? `（服务地址 ${entry.url}）` : ''}；或改用聚合网关模式（init --mcp-mode gateway），凭据由 lm-spec credentials login ${entry.name} 管理` };
  }
  if (!entry.installable) {
    return { entry: null, manual: `MCP ${entry.name} 不支持代为写入配置：${entry.note ?? '来源待核实'}` };
  }
  if (entry.name === GATEWAY_SERVER_NAME) {
    return { entry: gatewayEntry(), manual: null };
  }
  if (entry.kind === 'bundled' && entry.name === 'lm-swagger' && entry.host === 'lm-spec') {
    return { entry: { type: 'stdio', command: process.execPath, args: [path.join(packageRoot, 'bin', 'lm-spec.js'), 'mcp', 'serve', 'swagger'] }, manual: null };
  }
  if (entry.config && typeof entry.config === 'object') {
    return { entry: { ...entry.config }, manual: null };
  }
  if (entry.kind === 'npm' && entry.package) return { entry: { type: 'stdio', command: 'npx', args: [entry.package, 'mcp'] }, manual: null };
  if (entry.kind === 'http' && entry.url) return { entry: { type: 'http', url: entry.url }, manual: null };
  const reason = entry.note ?? '来源待核实，无法生成配置';
  return { entry: null, manual: `MCP ${entry.name} 无法自动写入：${reason}` };
}

/** TOML 值序列化：只处理清单里会出现的字符串、数字、布尔与字符串数组。 */
function tomlValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(tomlValue).join(', ')}]`;
  throw new Error(`MCP 配置包含无法写入 TOML 的值：${JSON.stringify(value)}`);
}

/** 追加一个 [mcp_servers.<名>] 段；嵌套对象写成子表。 */
function appendTomlServer(raw: string, name: string, entry: PlainObject, section: string): string {
  const lines = raw.length && !raw.endsWith('\n') ? [raw, ''] : raw.length ? [raw] : [];
  const nested: [string, PlainObject][] = [];
  lines.push(`[${section}.${name}]`);
  for (const [key, value] of Object.entries(entry)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) { nested.push([key, value as PlainObject]); continue; }
    lines.push(`${key} = ${tomlValue(value)}`);
  }
  for (const [key, value] of nested) {
    lines.push('', `[${section}.${name}.${key}]`);
    for (const [inner, item] of Object.entries(value)) lines.push(`${inner} = ${tomlValue(item)}`);
  }
  lines.push('');
  return lines.join('\n');
}

function insertJsonServer(raw: string | null, container: 'servers' | 'mcpServers', name: string, entry: PlainObject): string {
  if (raw === null) return `${JSON.stringify({ [container]: { [name]: entry } }, null, 2)}\n`;
  // 目标是 JSON，不能用 YAML 序列化回写：那会丢掉键的引号并把注释与后续内容并到一行。
  // 这里在原文本上定位容器对象，只插入一个新键，其余字节（含注释与格式）原样保留。
  const parsed = JSON.parse(stripJsonComments(raw)) as PlainObject;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('目标配置必须是 JSON 对象');
  const existing = parsed[container];
  if (existing !== undefined && (existing === null || typeof existing !== 'object' || Array.isArray(existing))) throw new Error(`目标配置的 ${container} 必须是对象`);
  if (existing && Object.prototype.hasOwnProperty.call(existing, name)) throw new Error(`目标配置中已存在服务 ${name}，请重新预览`);

  const insertion = `${JSON.stringify(name)}: ${JSON.stringify(entry, null, 2).replace(/\n/g, '\n  ')}`;
  const located = locateContainer(raw, container);
  if (existing !== undefined && located === null) throw new Error(`无法安全定位顶层 ${container}，未修改配置`);
  if (located === null) {
    // 没有该容器：在顶层对象起始处新增一个。
    const open = maskJsonComments(raw).indexOf('{');
    if (open < 0) throw new Error('目标配置不是 JSON 对象');
    const comma = Object.keys(parsed).length ? ',' : '';
    const candidate = `${raw.slice(0, open + 1)}\n  ${JSON.stringify(container)}: {\n    ${insertion}\n  }${comma}${raw.slice(open + 1)}`;
    try { JSON.parse(stripJsonComments(candidate)); }
    catch { throw new Error('插入 MCP 后配置无法解析，为避免损坏文件已停止'); }
    return candidate;
  }
  const { bodyStart, bodyEnd, hasEntries } = located;
  // 仅替换注释中的字符为空格，位置与原文一一对应；逗号放在最后一个有效字符后，不能落入行尾注释。
  const masked = maskJsonComments(raw);
  const inner = masked.slice(bodyStart, bodyEnd);
  let last = inner.length - 1;
  while (last >= 0 && /\s/.test(inner[last])) last--;
  const commaAt = bodyStart + last + 1;
  const candidate = hasEntries
    ? `${raw.slice(0, commaAt)},${raw.slice(commaAt, bodyEnd)}\n    ${insertion}\n  ${raw.slice(bodyEnd)}`
    : `${raw.slice(0, bodyEnd)}\n    ${insertion}\n  ${raw.slice(bodyEnd)}`;
  try { JSON.parse(stripJsonComments(candidate)); }
  catch { throw new Error('插入 MCP 后配置无法解析，为避免损坏文件已停止'); }
  return candidate;
}

/** 将 JSONC 注释替换为空格，保留字符串、换行和所有字符位置。 */
function maskJsonComments(raw: string): string {
  const result = raw.split('');
  let inString = false;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (inString) {
      if (char === '\\') { index++; continue; }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '"') { inString = true; continue; }
    if (char === '/' && raw[index + 1] === '/') {
      while (index < raw.length && raw[index] !== '\n' && raw[index] !== '\r') result[index++] = ' ';
      index--;
    } else if (char === '/' && raw[index + 1] === '*') {
      result[index++] = ' ';
      result[index] = ' ';
      while (++index < raw.length) {
        const end = raw[index] === '*' && raw[index + 1] === '/';
        if (raw[index] !== '\n' && raw[index] !== '\r') result[index] = ' ';
        if (end) { result[++index] = ' '; break; }
      }
    }
  }
  return result.join('');
}

/**
 * DSH 的 MCP 是 cordis.patch.yml 里的一个 dsh-mcp-client 插件实例。
 * 追加一个 insert 条目，保留原有 patch 内容与注释；已存在同名 serverName 时不重复插入。
 */
function insertDshPlugin(raw: string | null, name: string, entry: PlainObject, plugin: string): string {
  const config: PlainObject = { serverName: name };
  if (entry.type === 'http' || entry.url) {
    config.transport = 'streamable-http';
    config.url = entry.url;
    if (isRecord(entry.headers)) config.headers = entry.headers;
  } else {
    config.transport = 'stdio';
    config.command = entry.command;
    if (Array.isArray(entry.args) && entry.args.length) config.args = entry.args;
    if (isRecord(entry.env)) config.env = entry.env;
  }
  // patch 顶层是数组，必须带列表前缀 "-"，否则会被解析成映射而不是数组元素。
  const block = stringify([{ insert: [{ id: `mcp-${name}`, name: plugin, config }] }], { lineWidth: 0, indent: 2 });
  if (raw === null || !raw.trim()) return block;
  const document = parseDocument(raw, dshYamlOptions);
  if (document.errors.length) throw new Error(`无法解析 DSH patch 配置：${document.errors[0].message}`);
  const current = document.toJS();
  if (current !== null && current !== undefined && !Array.isArray(current)) throw new Error('DSH 的 cordis.patch.yml 顶层必须是数组');
  const text = raw.endsWith('\n') ? raw : `${raw}\n`;
  return `${text}${block}`;
}

/** 判断 DSH patch 中是否已配置该 serverName，避免重复插入。 */
function dshHasServer(raw: string | null, name: string): boolean {
  if (raw === null) return false;
  try {
    const parsed = parse(raw, dshYamlOptions);
    if (!Array.isArray(parsed)) return false;
    const entries = parsed.flatMap((item: unknown) => {
      if (!item || typeof item !== 'object') return [];
      const record = item as PlainObject;
      if (Array.isArray(record.insert)) return record.insert as unknown[];
      return [record];
    });
    return entries.some((item: unknown) => {
      if (!item || typeof item !== 'object') return false;
      const config = (item as PlainObject).config;
      return config && typeof config === 'object' && (config as PlainObject).serverName === name;
    });
  } catch {
    return false;
  }
}

function tomlValueLiteral(raw: string): unknown {
  const value = raw.trim();
  if (value.startsWith('"')) return JSON.parse(value);
  if (value.startsWith("'")) {
    if (!value.endsWith("'")) throw new Error('TOML 字符串未闭合');
    return value.slice(1, -1);
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(value)) return Number(value);
  if (value.startsWith('[') && value.endsWith(']')) {
    const body = value.slice(1, -1).trim();
    if (!body) return [];
    const items: string[] = [];
    let start = 0, quote = '', depth = 0;
    for (let i = 0; i < body.length; i++) {
      const ch = body[i];
      if (quote) { if (quote === '"' && ch === '\\') i++; else if (ch === quote) quote = ''; continue; }
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth--;
      else if (ch === ',' && depth === 0) { items.push(body.slice(start, i)); start = i + 1; }
    }
    items.push(body.slice(start));
    return items.filter(item => item.trim()).map(tomlValueLiteral);
  }
  throw new Error('不支持自动迁移该 TOML 值');
}

/** 仅读取常见的单行 TOML MCP 表；遇到无法转换的结构时返回 null，不猜测、不改源文件。 */
function readTomlServer(raw: string, section: string, name: string): PlainObject | null {
  if (name.includes('.')) return null;
  const prefix = `[${section}.${name}]`;
  const entry: PlainObject = {};
  let active = false;
  let nested = '';
  for (const original of raw.split(/\r?\n/)) {
    const line = original.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      if (line === prefix) { active = true; nested = ''; continue; }
      if (line.startsWith(`${prefix}.`) && line.endsWith(']')) { active = true; nested = line.slice(prefix.length + 1, -1); continue; }
      active = false;
      nested = '';
      continue;
    }
    if (!active) continue;
    const match = /^([A-Za-z0-9_-]+)\s*=\s*(.+)$/.exec(line);
    if (!match) return null;
    let value: unknown;
    try { value = tomlValueLiteral(match[2]); } catch { return null; }
    if (nested) {
      if (!isRecord(entry[nested])) entry[nested] = {};
      (entry[nested] as PlainObject)[match[1]] = value;
    } else entry[match[1]] = value;
  }
  return Object.keys(entry).length ? entry : null;
}

function readDshServer(raw: string, name: string): PlainObject | null {
  try {
    const parsed = parse(raw, dshYamlOptions);
    if (!Array.isArray(parsed)) return null;
    for (const item of parsed) {
      if (!isRecord(item)) continue;
      const entries = Array.isArray(item.insert) ? item.insert : [item];
      for (const candidate of entries) {
        if (!isRecord(candidate) || !isRecord(candidate.config) || candidate.config.serverName !== name) continue;
        const config = candidate.config;
        if (typeof config.url === 'string') return { type: 'http', url: config.url, ...(isRecord(config.headers) ? { headers: config.headers } : {}) };
        if (typeof config.command === 'string') return {
          type: 'stdio', command: config.command,
          ...(Array.isArray(config.args) ? { args: config.args } : {}),
          ...(isRecord(config.env) ? { env: config.env } : {}),
        };
      }
    }
  } catch { /* 源文件无法解析时拒绝迁移 */ }
  return null;
}

function readCandidateServer(raw: string, candidate: McpCandidate, name: string): PlainObject | null {
  try {
    if (candidate.format === 'toml') return readTomlServer(raw, candidate.section ?? 'mcp_servers', name);
    if (candidate.format === 'dsh-patch') return readDshServer(raw, name);
    const parsed = parseJsonc(raw);
    if (!parsed) return null;
    const containers = candidate.container ? [candidate.container] : ['servers', 'mcpServers'];
    for (const container of containers) {
      const entries = parsed[container];
      if (isRecord(entries) && isRecord(entries[name])) return entries[name] as PlainObject;
    }
  } catch { /* 不可安全解析的来源不作为迁移源 */ }
  return null;
}

function normalizeMcpUrl(value: string): string {
  try { return new URL(value).href; }
  catch { return value.trim(); }
}

/** MCP 服务身份按连接方式比较：stdio 比 command+args，远程服务比 URL。 */
export function sameMcpConnection(left: PlainObject, right: PlainObject): boolean {
  if (typeof left.url === 'string' && typeof right.url === 'string') {
    return normalizeMcpUrl(left.url) === normalizeMcpUrl(right.url);
  }
  if (typeof left.command === 'string' && typeof right.command === 'string') {
    const normalizeCommand = (value: string) => process.platform === 'win32' ? value.trim().toLowerCase() : value.trim();
    const leftArgs = Array.isArray(left.args) ? left.args : [];
    const rightArgs = Array.isArray(right.args) ? right.args : [];
    return normalizeCommand(left.command) === normalizeCommand(right.command)
      && JSON.stringify(leftArgs) === JSON.stringify(rightArgs);
  }
  return false;
}

/** 返回目标中与请求同名、已知别名或连接配置相同的 MCP 名称；只读，不修改配置。 */
export async function findEquivalentMcpAtTarget(
  target: McpConfigTarget,
  requestedName: string,
  expectedEntry: PlainObject | null,
): Promise<string | null> {
  const raw = await readOptional(target.file);
  if (raw === null) return null;
  let names: string[];
  if (target.format === 'dsh-patch') names = dshServerNames(raw);
  else if (target.format === 'toml') names = tomlServerNames(raw, target.tomlSection ?? 'mcp_servers', false);
  else {
    const parsed = parseJsonc(raw);
    if (!parsed) throw new Error(`无法安全解析 ${target.display}，未修改配置`);
    const entries = parsed[target.container ?? 'mcpServers'];
    if (entries !== undefined && !isRecord(entries)) throw new Error(`目标配置的 ${target.container ?? 'mcpServers'} 必须是对象`);
    names = isRecord(entries) ? Object.keys(entries) : [];
  }
  const candidate: McpCandidate = {
    file: target.file,
    host: target.agent,
    display: target.display,
    format: target.format,
    container: target.container,
    section: target.tomlSection,
  };
  for (const existingName of names) {
    if (mcpServerNameMatches(existingName, requestedName)) return existingName;
    if (!expectedEntry) continue;
    const existingEntry = readCandidateServer(raw, candidate, existingName);
    if (existingEntry && sameMcpConnection(existingEntry, expectedEntry)) return existingName;
  }
  return null;
}

/**
 * 将本机其他 Agent 配置里已存在的 MCP 服务复制到所选目标。
 * 只支持能安全解析和写入的 JSON、常见单行 TOML、DSH patch；源文件保留不动。
 */
export async function previewMcpTransferConfig(root: string, name: string, agent: McpAgent, scope: McpScope, profile?: string): Promise<McpConfigPreview | null> {
  validName(name, 'MCP 名称');
  const registry = await loadAgents(root);
  const target = resolveTarget(registry, root, agent, scope, process.env, profile);
  if (scope === 'project') await projectPath(root, path.relative(root, target.file));
  const baseline = await readOptional(target.file);
  const targetHas = target.format === 'dsh-patch' ? dshHasServer(baseline, name)
    : target.format === 'toml' ? baseline !== null && tomlServerNames(baseline, target.tomlSection!, false).includes(name)
    : baseline !== null && (() => { const parsed = parseJsonc(baseline); return Boolean(parsed && isRecord(parsed[target.container!]) && Object.prototype.hasOwnProperty.call(parsed[target.container!], name)); })();
  if (targetHas) return null;
  const candidates = await mcpConfigCandidates(root);
  for (const candidate of candidates) {
    if (path.resolve(candidate.file) === path.resolve(target.file)) continue;
    const source = await readOptional(candidate.file);
    if (source === null) continue;
    const entry = readCandidateServer(source, candidate, name);
    if (!entry) continue;
    let content: string;
    try {
      content = target.format === 'toml'
        ? appendTomlServer(baseline ?? '', name, entry, target.tomlSection!)
        : target.format === 'dsh-patch'
          ? insertDshPlugin(baseline, name, entry, target.plugin!)
          : insertJsonServer(baseline, target.container!, name, entry);
    } catch { return null; }
    const warnings = [`已从 ${candidate.display} 复制 MCP ${name} 的本机配置；源配置保留不动。请确认目标 Agent 支持该服务定义与凭据字段。`];
    const preview: McpConfigPreview = { name, target, kind: 'unknown', entry, content, baseline, alreadyConfigured: false, warnings, manual: null, hash: '' };
    preview.hash = digest({ name, target, entry, content, baseline });
    return preview;
  }
  return null;
}

/** 定位 "container": { ... } 的对象体范围；跳过字符串与注释，按花括号配平。 */
function locateContainer(raw: string, container: string): { bodyStart: number; bodyEnd: number; hasEntries: boolean } | null {
  const key = JSON.stringify(container);
  let inString = false;
  let outerDepth = 0;
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index];
    if (inString) {
      if (char === '\\') { index++; continue; }
      if (char === '"') inString = false;
      continue;
    }
    if (char === '/' && raw[index + 1] === '/') { while (index < raw.length && raw[index] !== '\n') index++; continue; }
    if (char === '/' && raw[index + 1] === '*') { index += 2; while (index < raw.length && !(raw[index] === '*' && raw[index + 1] === '/')) index++; index++; continue; }
    if (char === '{' || char === '[') { outerDepth++; continue; }
    if (char === '}' || char === ']') { outerDepth--; continue; }
    if (char !== '"') continue;
    if (outerDepth !== 1) { inString = true; continue; }
    if (!raw.startsWith(key, index)) { inString = true; continue; }
    let cursor = index + key.length;
    while (cursor < raw.length && /\s/.test(raw[cursor])) cursor++;
    if (raw[cursor] !== ':') { inString = true; continue; }
    cursor++;
    while (cursor < raw.length && /\s/.test(raw[cursor])) cursor++;
    if (raw[cursor] !== '{') return null;
    const bodyStart = cursor + 1;
    let depth = 1;
    let body = cursor + 1;
    let bodyInString = false;
    for (; body < raw.length; body++) {
      const item = raw[body];
      if (bodyInString) {
        if (item === '\\') { body++; continue; }
        if (item === '"') bodyInString = false;
        continue;
      }
      if (item === '"') { bodyInString = true; continue; }
      if (item === '/' && raw[body + 1] === '/') {
        while (body < raw.length && raw[body] !== '\n' && raw[body] !== '\r') body++;
        continue;
      }
      if (item === '/' && raw[body + 1] === '*') {
        body += 2;
        while (body < raw.length && !(raw[body] === '*' && raw[body + 1] === '/')) body++;
        body++;
        continue;
      }
      if (item === '{') depth++;
      else if (item === '}') { depth--; if (depth === 0) break; }
    }
    if (depth !== 0) throw new Error('目标配置的花括号不配平，无法安全写入');
    const inner = raw.slice(bodyStart, body);
    return { bodyStart, bodyEnd: body, hasEntries: stripJsonComments(inner).trim().length > 0 };
  }
  return null;
}

/**
 * 预览把某个 MCP 写入指定宿主配置。只读文件，不写任何内容。
 * 已配置的服务不重复写入；来源不明或需要凭据时只给人工指引。
 */
export async function previewMcpConfig(root: string, name: string, agent: McpAgent, scope: McpScope, profile?: string): Promise<McpConfigPreview> {
  validName(name, 'MCP 名称');
  if (agent === 'copilot' && scope === 'shared' && profile) await assertVscodeProfile(root, profile);
  const registry = await loadAgents(root);
  const target = resolveTarget(registry, root, agent, scope, process.env, profile);
  if (scope === 'project') await projectPath(root, path.relative(root, target.file));
  const catalog: ResourceCatalog = await loadCatalog(root);
  // lm-spec 网关服务由代码内置生成，不要求清单登记。
  const declared: CatalogMcp | undefined = name === GATEWAY_SERVER_NAME
    ? { name, kind: 'bundled', installable: true, host: 'lm-spec', proxy: 'builtin' }
    : catalog.mcps[name];
  const warnings: string[] = [];
  if (!declared) {
    const baseline = await readOptional(target.file);
    const alreadyConfigured = target.format === 'dsh-patch' ? dshHasServer(baseline, name)
      : target.format === 'toml' ? baseline !== null && tomlServerNames(baseline, target.tomlSection!, false).includes(name)
      : baseline !== null && (() => {
        const parsed = parseJsonc(baseline);
        if (!parsed) throw new Error(`无法安全解析 ${target.display}，未修改配置`);
        const container = parsed[target.container!];
        if (container !== undefined && !isRecord(container)) throw new Error(`目标配置的 ${target.container} 必须是对象`);
        return Boolean(isRecord(container) && Object.prototype.hasOwnProperty.call(container, name));
      })();
    const preview: McpConfigPreview = {
      name, target, kind: 'unknown', entry: null, content: null, baseline, alreadyConfigured,
      warnings: alreadyConfigured ? [`MCP ${name} 已在目标 Agent 配置中存在，本次保留原配置`] : warnings,
      manual: alreadyConfigured ? null : `MCP ${name} 未收录在资源清单 ${catalog.file} 中，无法确定配置内容。请先把来源补进清单，或自行在 ${target.display} 中配置`, hash: '',
    };
    preview.hash = digest({ name, target, entry: null, content: null, baseline: preview.baseline });
    return preview;
  }

  const baseline = await readOptional(target.file);
  // TOML 存在无法安全判断的结构时拒绝写入，不能把解析失败当作服务缺失。
  const targetTomlNames = target.format === 'toml' && baseline !== null
    ? tomlServerNames(baseline, target.tomlSection!) : [];
  let targetJsonHasServer = false;
  if (target.format === 'json' && baseline !== null) {
    const parsed = parseJsonc(baseline);
    if (!parsed) throw new Error(`无法安全解析 ${target.display}，未修改配置`);
    const container = parsed[target.container!];
    if (container !== undefined && (container === null || typeof container !== 'object' || Array.isArray(container))) {
      throw new Error(`目标配置的 ${target.container} 必须是对象`);
    }
    targetJsonHasServer = Boolean(container && Object.prototype.hasOwnProperty.call(container, name));
  }
  // 判断所选目标文件：其他宿主或作用域中已有服务，不代表目标也已配置。
  const alreadyConfigured = target.format === 'dsh-patch'
    ? dshHasServer(baseline, name)
    : target.format === 'toml' ? targetTomlNames.includes(name)
    : targetJsonHasServer;
  const { entry, manual } = entryFor(declared);
  let content: string | null = null;
  if (alreadyConfigured) {
    warnings.push(`MCP ${name} 已在目标宿主配置中命中（${target.display}），本次不重复写入`);
  } else if (entry) {
    content = target.format === 'toml'
      ? appendTomlServer(baseline ?? '', name, entry, target.tomlSection!)
      : target.format === 'dsh-patch'
        ? insertDshPlugin(baseline, name, entry, target.plugin!)
        : insertJsonServer(baseline, target.container!, name, entry);
    if (scope === 'shared') warnings.push(`目标 ${target.file} 在项目工作区之外，属于 ${agent} 的用户级配置`);
    if (baseline === null) warnings.push(`${target.display} 当前不存在，将新建该文件`);
    if (declared.requiresAuth) warnings.push(`该服务需要凭据，写入的配置不含任何令牌，请自行按宿主方式补充`);
    if (target.format === 'dsh-patch') warnings.push(`写入的是 profile ${target.profile} 的 patch 层；DSH 支持热替换，保存后该服务即生效`);
  }
  const preview: McpConfigPreview = { name, target, kind: declared.kind, entry, content, baseline, alreadyConfigured, warnings, manual, hash: '' };
  preview.hash = digest({ name, target, entry, content, baseline });
  return preview;
}

/** 按预览写入；目标文件在预览之后被改动时中止，避免覆盖他人修改。 */
export async function applyMcpConfig(root: string, preview: McpConfigPreview): Promise<McpConfigApplyResult> {
  if (!preview || typeof preview !== 'object') throw new Error('MCP 配置预览无效，请重新预览');
  if (digest({ name: preview.name, target: preview.target, entry: preview.entry, content: preview.content, baseline: preview.baseline }) !== preview.hash) {
    throw new Error('MCP 配置预览已过期或内容变化，请重新预览后再应用');
  }
  if (preview.content === null) throw new Error(preview.manual ?? '该 MCP 无法自动写入配置，请按提示人工配置');
  if (preview.target.agent === 'copilot' && preview.target.scope === 'shared' && preview.target.profile) await assertVscodeProfile(root, preview.target.profile);
  const registry = await loadAgents(root);
  const expected = resolveTarget(registry, root, preview.target.agent, preview.target.scope, process.env, preview.target.profile);
  if (path.resolve(preview.target.file) !== path.resolve(expected.file)) throw new Error('MCP 配置目标与当前工作区或宿主位置不一致，请重新预览');
  const current = await readOptional(expected.file);
  if (current !== preview.baseline) throw new Error(`${expected.display} 在预览之后已变化，为避免覆盖未执行写入，请重新预览`);
  await mkdir(path.dirname(expected.file), { recursive: true });
  await writeFile(expected.file, preview.content, 'utf8');
  return { name: preview.name, file: expected.file, created: preview.baseline === null, bytes: Buffer.byteLength(preview.content, 'utf8') };
}
