import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { packageRoot, projectPath, validName, type PlainObject } from '../../project/config/index.js';

/** 宿主配置的写法。json 用容器键，toml 用段，dsh-patch 用插件实例列表。 */
export type AgentFormat = 'json' | 'toml' | 'dsh-patch';

export interface AgentDefinition {
  id: string;
  display: string;
  format: AgentFormat;
  /** json 格式承载服务的顶层键。 */
  container?: 'servers' | 'mcpServers';
  /** 项目级配置路径模板；缺省表示该宿主没有项目级位置。 */
  project?: string;
  /** 用户级配置路径模板。 */
  shared?: string;
  /** toml 的段前缀，例如 mcp_servers。 */
  tomlSection?: string;
  /** dsh 的默认 profile 与插件名。 */
  defaultProfile?: string;
  plugin?: string;
  /** 探测时扫描的位置模板，可含 * 匹配一层目录。 */
  probeGlob?: string;
  profilePath?: string;
  note?: string;
  /** Host-native capabilities and capabilities integrated by the lm-spec adapter. */
  capabilities?: PlainObject;
  /** Source files supporting the declared lm-spec integrations. */
  implementationEvidence?: PlainObject;
}

export interface ProjectFallback {
  path: string;
  format: AgentFormat;
  container?: 'servers' | 'mcpServers';
}

export interface AgentRegistry {
  version: number;
  file: string;
  agents: Record<string, AgentDefinition>;
  projectFallbacks: ProjectFallback[];
}

function object(value: unknown, label: string): PlainObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是对象`);
  return value as PlainObject;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

const CAPABILITY_STATES = ['conditional', 'unverified'];

function validateCapabilityState(value: unknown, label: string): void {
  if (typeof value !== 'boolean' && !(typeof value === 'string' && CAPABILITY_STATES.includes(value))) {
    throw new Error(`${label} 必须是 true、false、conditional 或 unverified`);
  }
}

function validateStringList(value: unknown, label: string): void {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string' || !item.trim())) throw new Error(`${label} 必须是字符串列表，且每个元素都不能为空`);
}

function validateCapabilities(id: string, value: unknown): PlainObject {
  const capabilities = object(value, `宿主 ${id} capabilities`);
  if (capabilities.host !== undefined) {
    const host = object(capabilities.host, `宿主 ${id} capabilities.host`);
    if (host.interaction !== undefined) {
      const interaction = object(host.interaction, `宿主 ${id} capabilities.host.interaction`);
      if (interaction.native !== undefined) {
        const native = object(interaction.native, `宿主 ${id} capabilities.host.interaction.native`);
        if (native.status !== undefined) validateCapabilityState(native.status, `宿主 ${id} host.interaction.native.status`);
        for (const key of ['methods', 'limits', 'evidence']) if (native[key] !== undefined) validateStringList(native[key], `宿主 ${id} host.interaction.native.${key}`);
      }
      if (interaction.conversationalFallback !== undefined) validateCapabilityState(interaction.conversationalFallback, `宿主 ${id} host.interaction.conversationalFallback`);
    }
    if (host.subagent !== undefined) {
      const subagent = object(host.subagent, `宿主 ${id} capabilities.host.subagent`);
      if (subagent.native !== undefined) {
        const native = object(subagent.native, `宿主 ${id} capabilities.host.subagent.native`);
        if (native.status !== undefined) validateCapabilityState(native.status, `宿主 ${id} host.subagent.native.status`);
        for (const key of ['methods', 'limits', 'evidence']) if (native[key] !== undefined) validateStringList(native[key], `宿主 ${id} host.subagent.native.${key}`);
      }
    }
    if (host.hooks !== undefined) {
      const hooks = object(host.hooks, `宿主 ${id} capabilities.host.hooks`);
      if (hooks.status !== undefined) validateCapabilityState(hooks.status, `宿主 ${id} host.hooks.status`);
      for (const key of ['events', 'limitations']) if (hooks[key] !== undefined) validateStringList(hooks[key], `宿主 ${id} host.hooks.${key}`);
    }
  }
  if (capabilities.lmSpec !== undefined) {
    const lmSpec = object(capabilities.lmSpec, `宿主 ${id} capabilities.lmSpec`);
    if (lmSpec.adapterRegistered !== undefined && typeof lmSpec.adapterRegistered !== 'boolean') throw new Error(`宿主 ${id} lmSpec.adapterRegistered 必须是布尔值`);
    if (lmSpec.operations !== undefined) {
      const operations = object(lmSpec.operations, `宿主 ${id} capabilities.lmSpec.operations`);
      for (const operation of ['start', 'queryStatus', 'readResult', 'cancel', 'resume']) {
        if (operations[operation] !== undefined && typeof operations[operation] !== 'boolean') throw new Error(`宿主 ${id} lmSpec.operations.${operation} 必须是布尔值`);
      }
    }
    if (lmSpec.hooks !== undefined) {
      const hooks = object(lmSpec.hooks, `宿主 ${id} capabilities.lmSpec.hooks`);
      if (hooks.integrated !== undefined && typeof hooks.integrated !== 'boolean') throw new Error(`宿主 ${id} lmSpec.hooks.integrated 必须是布尔值`);
      if (hooks.handledEvents !== undefined) validateStringList(hooks.handledEvents, `宿主 ${id} lmSpec.hooks.handledEvents`);
    }
    if (lmSpec.codeEvidence !== undefined) throw new Error(`宿主 ${id} 的实现证据应放在 implementationEvidence，不能放在 lmSpec.codeEvidence`);
  }
  return capabilities;
}

function validateImplementationEvidence(id: string, value: unknown): PlainObject | undefined {
  if (value === undefined) return undefined;
  const evidence = object(value, `宿主 ${id} implementationEvidence`);
  for (const [category, files] of Object.entries(evidence)) validateStringList(files, `宿主 ${id} implementationEvidence.${category}`);
  return evidence;
}

const FORMATS: AgentFormat[] = ['json', 'toml', 'dsh-patch'];
const CONTAINERS = ['servers', 'mcpServers'];

/** 路径模板只允许已知锚点，避免写入任意绝对路径。 */
function pathTemplate(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Error(`${label}必须是非空字符串`);
  const anchors = text.match(/\{[^}]*\}/g) ?? [];
  for (const anchor of anchors) {
    if (!['{home}', '{appData}', '{root}', '{profile}'].includes(anchor)) throw new Error(`${label}包含未知占位符：${anchor}`);
  }
  if (!anchors.length) throw new Error(`${label}必须使用 {{home}}、{{appData}}、{{root}} 或 {{profile}} 锚点，不能写死绝对路径`);
  if (text.includes('..')) throw new Error(`${label}不能使用 ..`);
  return text;
}

function parseRegistry(raw: string, file: string): AgentRegistry {
  const document = object(parse(raw, { uniqueKeys: true }), `宿主清单 ${file}`);
  if (document.version !== 1) throw new Error(`宿主清单 ${file} 的 version 必须是 1`);
  const agents: Record<string, AgentDefinition> = {};
  for (const [id, entry] of Object.entries(object(document.agents ?? {}, `${file} 的 agents`))) {
    validName(id, '宿主 id');
    const item = object(entry, `宿主 ${id}`);
    const format = item.format as AgentFormat;
    if (!FORMATS.includes(format)) throw new Error(`宿主 ${id} 的 format 只能是 ${FORMATS.join('、')}`);
    const container = optionalText(item.container);
    if (container && !CONTAINERS.includes(container)) throw new Error(`宿主 ${id} 的 container 只能是 ${CONTAINERS.join('、')}`);
    if (format === 'json' && !container) throw new Error(`宿主 ${id} 是 json 格式，必须声明 container`);
    const project = item.project === undefined ? undefined : pathTemplate(item.project, `宿主 ${id} 的 project`);
    const shared = item.shared === undefined ? undefined : pathTemplate(item.shared, `宿主 ${id} 的 shared`);
    if (!project && !shared) throw new Error(`宿主 ${id} 至少要声明 project 或 shared 之一`);
    if (format === 'dsh-patch' && !optionalText(item.plugin)) throw new Error(`宿主 ${id} 是 dsh-patch 格式，必须声明 plugin`);
    if (format === 'toml' && !optionalText(item.tomlSection)) throw new Error(`宿主 ${id} 是 toml 格式，必须声明 tomlSection`);
    // 按 profile 分目录的宿主必须给出扫描模板，否则探测会把 {profile} 展开成空串，指向不存在的位置。
    const probeGlob = item.probeGlob === undefined ? undefined : pathTemplate(item.probeGlob, `宿主 ${id} 的 probeGlob`);
    const profilePath = item.profilePath === undefined ? undefined : pathTemplate(item.profilePath, `宿主 ${id} 的 profilePath`);
    const capabilities = item.capabilities === undefined ? undefined : validateCapabilities(id, item.capabilities);
    const implementationEvidence = validateImplementationEvidence(id, item.implementationEvidence);
    if (profilePath && (!profilePath.includes('{profile}') || !probeGlob)) throw new Error(`宿主 ${id} 的 profilePath 必须包含 {profile} 且声明 probeGlob`);
    if (!probeGlob && [project, shared].some(template => template?.includes('{profile}'))) {
      throw new Error(`宿主 ${id} 的位置使用了 {{profile}}，必须声明 probeGlob 说明探测时扫描哪些 profile`);
    }
    agents[id] = {
      id,
      display: optionalText(item.display) ?? id,
      format,
      ...(container ? { container: container as 'servers' | 'mcpServers' } : {}),
      ...(project ? { project } : {}),
      ...(shared ? { shared } : {}),
      ...(optionalText(item.tomlSection) ? { tomlSection: optionalText(item.tomlSection)! } : {}),
      ...(optionalText(item.defaultProfile) ? { defaultProfile: optionalText(item.defaultProfile)! } : {}),
      ...(optionalText(item.plugin) ? { plugin: optionalText(item.plugin)! } : {}),
      ...(probeGlob ? { probeGlob } : {}),
      ...(profilePath ? { profilePath } : {}),
      ...(optionalText(item.note) ? { note: optionalText(item.note)! } : {}),
      ...(capabilities ? { capabilities } : {}),
      ...(implementationEvidence ? { implementationEvidence } : {}),
    };
  }
  const projectFallbacks: ProjectFallback[] = [];
  const fallbacks = document.projectFallbacks ?? [];
  if (!Array.isArray(fallbacks)) throw new Error(`${file} 的 projectFallbacks 必须是列表`);
  for (const entry of fallbacks) {
    const item = object(entry, 'projectFallbacks 条目');
    const format = item.format as AgentFormat;
    if (!FORMATS.includes(format)) throw new Error(`projectFallbacks 的 format 只能是 ${FORMATS.join('、')}`);
    const container = optionalText(item.container);
    if (format === 'json' && !container) throw new Error('projectFallbacks 的 json 条目必须声明 container');
    projectFallbacks.push({
      path: pathTemplate(item.path, 'projectFallbacks 的 path'),
      format,
      ...(container ? { container: container as 'servers' | 'mcpServers' } : {}),
    });
  }
  return { version: 1, file, agents, projectFallbacks };
}

export function validProfileId(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value === 'default') throw new Error('profile 标识无效');
}

/**
 * VS Code 把用户可见的 profile 名称保存在 globalStorage/storage.json；
 * 这里只读名称映射，读不到或格式变化时回退用 profile 目录 ID 展示。
 */
async function vscodeProfileNames(environment: NodeJS.ProcessEnv): Promise<Map<string, string>> {
  const appData = environment.APPDATA || path.join(homedir(), 'AppData', 'Roaming');
  const file = path.join(appData, 'Code', 'User', 'globalStorage', 'storage.json');
  const names = new Map<string, string>();
  let raw: string;
  try { raw = await readFile(file, 'utf8'); }
  catch { return names; }
  let document: unknown;
  try { document = JSON.parse(raw); }
  catch { return names; }
  if (!document || typeof document !== 'object' || Array.isArray(document)) return names;
  const entries = (document as PlainObject).userDataProfiles;
  if (!Array.isArray(entries)) return names;
  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as PlainObject;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    const location = typeof item.location === 'string' ? item.location.trim() : '';
    if (!name || !location) continue;
    names.set(location, name);
    // 内置 profile 的 location 可能是 builtin/agents，而目录名是 builtin；保留首段作为目录映射。
    const segment = location.split('/')[0];
    if (segment && segment !== location) names.set(segment, name);
  }
  return names;
}

export async function vscodeProfiles(root: string, environment: NodeJS.ProcessEnv = process.env): Promise<{ id: string; display: string }[]> {
  const registry = await loadAgents(root, environment);
  const definition = registry.agents.copilot;
  if (!definition?.shared) return [];
  const names = await vscodeProfileNames(environment);
  const profiles = [{ id: 'default', display: `默认：${displayPath(expandTemplate(definition.shared, root, environment), root, environment)}` }];
  if (!definition.profilePath || !definition.probeGlob) return profiles;
  const matches = await expandProbeGlob(definition.probeGlob, root, environment);
  for (const match of matches) {
    const id = path.basename(path.dirname(match.file));
    try { validProfileId(id); } catch { continue; }
    const name = names.get(id) ?? id;
    profiles.push({ id, display: `${name}：${match.label}` });
  }
  return profiles;
}

export async function assertVscodeProfile(root: string, profile: string, environment: NodeJS.ProcessEnv = process.env): Promise<void> {
  if (profile !== 'default') validProfileId(profile);
  if (!(await vscodeProfiles(root, environment)).some(item => item.id === profile)) {
    throw new Error(`VS Code profile ${profile} 不存在，请选择实际存在的 profile`);
  }
}

/**
 * 读取宿主清单。项目 `.spec/agents.yaml` 覆盖包内默认，
 * `LM_SPEC_AGENTS` 可指向其他文件；都不存在时用包内 assets/agents.yaml。
 */
export async function loadAgents(root: string, environment: NodeJS.ProcessEnv = process.env): Promise<AgentRegistry> {
  const candidates: string[] = [];
  if (environment.LM_SPEC_AGENTS) candidates.push(path.resolve(environment.LM_SPEC_AGENTS));
  candidates.push(await projectPath(root, '.spec/agents.yaml'));
  candidates.push(path.join(packageRoot, 'assets', 'agents.yaml'));
  for (const file of candidates) {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
    return parseRegistry(raw, file);
  }
  throw new Error(`找不到宿主清单，请确认 lm-spec 安装完整或提供 .spec/agents.yaml（已查：${candidates.join('、')}）`);
}

/** 读取 lm-spec 包内 MCP 支持宿主全集，不受项目级清单覆盖影响。 */
export async function loadSupportedAgents(): Promise<AgentRegistry> {
  const file = path.join(packageRoot, 'assets', 'agents.yaml');
  return parseRegistry(await readFile(file, 'utf8'), file);
}

export function agentDefinition(registry: AgentRegistry, id: string): AgentDefinition {
  const found = registry.agents[id];
  if (!found) throw new Error(`--agent 只能是 ${Object.keys(registry.agents).join('、')}（清单 ${registry.file}）`);
  return found;
}

/** 展开路径模板；profile 只在 dsh 这类按 profile 分目录的宿主用到。 */
export function expandTemplate(
  template: string,
  root: string,
  environment: NodeJS.ProcessEnv = process.env,
  profile?: string,
): string {
  const home = homedir();
  const appData = environment.APPDATA || path.join(home, 'AppData', 'Roaming');
  const expanded = template
    .replace(/\{home\}/g, home)
    .replace(/\{appData\}/g, appData)
    .replace(/\{root\}/g, root)
    .replace(/\{profile\}/g, profile ?? '');
  if (expanded.includes('{')) throw new Error(`路径模板未完全展开：${template}`);
  return path.resolve(expanded);
}

/** 展示用路径：把主目录与应用数据目录还原成占位符，避免输出里堆本机绝对路径。 */
export function displayPath(absolute: string, root: string, environment: NodeJS.ProcessEnv = process.env): string {
  const home = homedir();
  const appData = environment.APPDATA || path.join(home, 'AppData', 'Roaming');
  const relativeToRoot = path.relative(root, absolute);
  if (relativeToRoot && !relativeToRoot.startsWith('..') && !path.isAbsolute(relativeToRoot)) return relativeToRoot.replace(/\\/g, '/');
  if (absolute.startsWith(appData)) return `%APPDATA%${absolute.slice(appData.length)}`.replace(/\\/g, '/');
  if (absolute.startsWith(home)) return `~${absolute.slice(home.length)}`.replace(/\\/g, '/');
  return absolute.replace(/\\/g, '/');
}

/** 展开 probeGlob 里的一层 * 通配，返回实际存在的候选文件。 */
export async function expandProbeGlob(
  template: string,
  root: string,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; label: string }[]> {
  if (!template.includes('*')) {
    const file = expandTemplate(template, root, environment);
    return [{ file, label: displayPath(file, root, environment) }];
  }
  const [before, after] = template.split('*');
  const directory = expandTemplate(before.replace(/\/$/, ''), root, environment);
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const found: { file: string; label: string }[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.resolve(path.join(directory, entry.name, after.replace(/^\//, '')));
    found.push({ file, label: displayPath(file, root, environment) });
  }
  return found;
}
