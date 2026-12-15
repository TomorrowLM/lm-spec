import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, parseDocument } from 'yaml';
import { readLayered, projectPath, readYaml, type PlainObject } from './index.js';
import { validProfileId, type AgentDefinition } from '../../resources/agents/index.js';
import type { SkillInstallTarget } from '../../resources/skills/install.js';
import type { McpAgent, McpScope } from '../../mcp/config/index.js';

/** 个人层保存的资源写入位置；只影响本机，不进 Git。 */
export interface McpTargetConfig {
  agent: McpAgent;
  scope: McpScope;
  profile?: string;
}

export interface ResourceConfig {
  skillInstall?: SkillInstallTarget;
  mcpTargets: McpTargetConfig[];
  /** MCP 接入模式：local（默认）逐个写宿主配置；gateway 只配一条 lm-spec 聚合网关。 */
  mcpMode?: 'gateway' | 'local';
}

export interface ResourceConfigPreview {
  path: '.spec/user.yaml';
  config: ResourceConfig;
  /** 保存到个人层的资源清单；只有非 null 时才整体替换 resources.skills/mcps。 */
  selectedResources: { skills: string[] | null; mcps: string[] | null };
  content: string;
  baseline: string | null;
  changes: string[];
  warnings: string[];
  hash: string;
}

export interface ResourceConfigApplyResult {
  path: '.spec/user.yaml';
  bytes: number;
  changes: string[];
}

export interface UserSetupSettings {
  agents?: string[];
  skillInstall?: SkillInstallTarget;
  mcpMode?: 'gateway' | 'local';
  mcpTargets?: McpTargetConfig[];
  flows?: { enabled: string[]; default: string };
}

function isRecord(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function targetKey(target: McpTargetConfig): string {
  return `${target.agent}:${target.scope}${target.profile ? `:${target.profile}` : ''}`;
}

/** 校验并去重目标；同一 agent+scope+profile 只保留一条。 */
export function normalizeResourceConfig(registry: Record<string, AgentDefinition>, input: ResourceConfig): { config: ResourceConfig; warnings: string[] } {
  const warnings: string[] = [];
  const skillInstall = input.skillInstall;
  if (skillInstall !== undefined && skillInstall !== 'project' && skillInstall !== 'shared') {
    throw new Error("resources.skillInstall 只能是 'project' 或 'shared'");
  }
  if (input.mcpMode !== undefined && input.mcpMode !== 'gateway' && input.mcpMode !== 'local') {
    throw new Error("resources.mcpMode 只能是 'gateway' 或 'local'");
  }
  if (!Array.isArray(input.mcpTargets)) throw new Error('resources.mcpTargets 必须是列表');
  const targets: McpTargetConfig[] = [];
  const seen = new Set<string>();
  for (const raw of input.mcpTargets) {
    if (!isRecord(raw)) throw new Error('resources.mcpTargets 每项必须是对象');
    const agent = raw.agent;
    const scope = raw.scope;
    if (typeof agent !== 'string' || !registry[agent]) throw new Error(`resources.mcpTargets 的 agent 无效：${String(agent)}`);
    if (scope !== 'project' && scope !== 'shared') throw new Error(`MCP 配置位置只能是 'project' 或 'shared'：${agent}`);
    const definition = registry[agent];
    const template = scope === 'project' ? definition.project : definition.shared;
    if (!template) throw new Error(`${definition.display} 没有${scope === 'project' ? '项目级' : '用户级'} MCP 配置位置`);
    let profile: string | undefined;
    if (raw.profile !== undefined) {
      if (typeof raw.profile !== 'string' || !raw.profile.trim()) throw new Error(`resources.mcpTargets.profile 必须是非空字符串：${agent}`);
      profile = raw.profile.trim();
      if (agent === 'copilot') validProfileId(profile);
      else if (template.includes('{profile}')) validProfileId(profile);
    }
    if (template.includes('{profile}') && !profile && !(definition.defaultProfile)) {
      throw new Error(`${definition.display} 需要 profile；请保存 target.profile`);
    }
    const key = targetKey({ agent, scope, ...(profile ? { profile } : {}) });
    if (seen.has(key)) { warnings.push(`重复的 MCP 目标已合并：${key}`); continue; }
    seen.add(key);
    targets.push({ agent, scope, ...(profile ? { profile } : {}) });
  }
  return { config: { ...(skillInstall ? { skillInstall } : {}), ...(input.mcpMode ? { mcpMode: input.mcpMode } : {}), mcpTargets: targets }, warnings };
}

/**
 * 读取个人层资源位置。legacy 单层配置没有这些字段，返回空配置。
 * 这里只解析 user.yaml，不验证宿主配置；执行时由 skill install / mcp config 复核。
 */
export async function readResourceConfig(root: string): Promise<ResourceConfig> {
  const file = await projectPath(root, '.spec/user.yaml');
  let document: PlainObject;
  try {
    document = await readYaml(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { mcpTargets: [] };
    throw error;
  }
  if (document.version !== 2) return { mcpTargets: [] };
  const resources = isRecord(document.resources) ? document.resources : {};
  const skillInstall = resources.skillInstall;
  if (skillInstall !== undefined && skillInstall !== 'project' && skillInstall !== 'shared') {
    throw new Error("resources.skillInstall 只能是 'project' 或 'shared'");
  }
  const mcpMode = resources.mcpMode;
  if (mcpMode !== undefined && mcpMode !== 'gateway' && mcpMode !== 'local') {
    throw new Error("resources.mcpMode 只能是 'gateway' 或 'local'");
  }
  const rawTargets = Array.isArray(resources.mcpTargets) ? resources.mcpTargets : [];
  const targets: McpTargetConfig[] = [];
  for (const raw of rawTargets) {
    if (!isRecord(raw) || typeof raw.agent !== 'string' || (raw.scope !== 'project' && raw.scope !== 'shared')) {
      throw new Error('.spec/user.yaml 的 resources.mcpTargets 无效，请重新执行 lm-spec setup');
    }
    targets.push({ agent: raw.agent, scope: raw.scope, ...(typeof raw.profile === 'string' && raw.profile.trim() ? { profile: raw.profile.trim() } : {}) });
  }
  return {
    ...(skillInstall !== undefined ? { skillInstall } : {}),
    ...(mcpMode !== undefined ? { mcpMode: mcpMode as 'gateway' | 'local' } : {}),
    mcpTargets: targets,
  };
}

/**
 * 预览把 skillInstall 与 mcpTargets 定点写入 resources；其余个人配置与注释保留。
 * 保存会整体替换 mcpTargets；不填的字段不会删除其他资源记录。
 */
export async function previewResourceConfig(
  root: string,
  registry: Record<string, AgentDefinition>,
  input: ResourceConfig,
): Promise<ResourceConfigPreview> {
  const { config, warnings } = normalizeResourceConfig(registry, input);
  const file = await projectPath(root, '.spec/user.yaml');
  let baseline: string | null;
  try {
    baseline = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      baseline = null;
    } else {
      throw error;
    }
  }
  const document = parseDocument(baseline ?? 'version: 2\n', { uniqueKeys: true });
  if (document.errors.length) throw new Error(`无法解析 .spec/user.yaml：${document.errors[0].message}`);
  const current = document.toJS() ?? {};
  if (current.version !== 2) {
    throw new Error('.spec/user.yaml 是旧格式，请先执行 lm-spec init 迁移后保存资源位置');
  }
  const existingResources = isRecord(current.resources) ? current.resources : {};
  const existingTargets = Array.isArray(existingResources.mcpTargets) ? existingResources.mcpTargets : [];
  const existingSkill = typeof existingResources.skillInstall === 'string' ? existingResources.skillInstall : undefined;
  const changes: string[] = [];
  if (config.skillInstall !== existingSkill) changes.push(`resources.skillInstall：${existingSkill ?? '未设置'} → ${config.skillInstall}`);
  const existingMode = typeof existingResources.mcpMode === 'string' ? existingResources.mcpMode : undefined;
  if (config.mcpMode !== existingMode) changes.push(`resources.mcpMode：${existingMode ?? '未设置（默认 local）'} → ${config.mcpMode ?? '未设置（默认 local）'}`);
  const before = new Set(existingTargets.map((item: unknown) => JSON.stringify(item)));
  const after = new Set(config.mcpTargets.map(item => JSON.stringify(item)));
  for (const item of config.mcpTargets) if (!before.has(JSON.stringify(item))) changes.push(`resources.mcpTargets 新增 ${targetKey(item)}`);
  for (const raw of existingTargets) if (!after.has(JSON.stringify(raw))) changes.push(`resources.mcpTargets 移除 ${JSON.stringify(raw)}`);
  if (!changes.length) changes.push('资源写入位置未变化');
  if (document.get('resources') === null || document.get('resources') === undefined) {
    document.setIn(['resources'], document.createNode({}));
  }
  document.setIn(['resources', 'skillInstall'], document.createNode(config.skillInstall));
  document.setIn(['resources', 'mcpMode'], document.createNode(config.mcpMode));
  document.setIn(['resources', 'mcpTargets'], document.createNode(config.mcpTargets));
  const content = document.toString({ lineWidth: 120 });
  const preview: ResourceConfigPreview = { path: '.spec/user.yaml', config, selectedResources: { skills: null, mcps: null }, content, baseline, changes, warnings, hash: '' };
  preview.hash = digest({ config, content, baseline });
  return preview;
}

/**
 * 预览个人层资源清单的整体替换。
 * null 表示保留当前清单；数组是完整替换，用于用户显式去掉不想接入的技能或 MCP。
 */
export async function previewUserResources(
  root: string,
  selected: { skills?: string[]; mcps?: string[] },
  settings: UserSetupSettings = {},
): Promise<ResourceConfigPreview> {
  const file = await projectPath(root, '.spec/user.yaml');
  let baseline: string | null;
  try { baseline = await readFile(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') baseline = null;
    else throw error;
  }
  const document = parseDocument(baseline ?? 'version: 2\n', { uniqueKeys: true });
  if (document.errors.length) throw new Error(`无法解析 .spec/user.yaml：${document.errors[0].message}`);
  const current = document.toJS() ?? {};
  if (current.version !== 2) {
    throw new Error('.spec/user.yaml 是旧格式，请先执行 lm-spec init 迁移后保存资源清单');
  }
  const enabled = current.resources && typeof current.resources === 'object' && !Array.isArray(current.resources)
    ? current.resources as PlainObject
    : {};
  const configured = readLayered(root).then(result => result.config).catch(() => ({}) as PlainObject);
  const merged = await configured;
  const selectedSkills = selected.skills ?? (Array.isArray(enabled.skills) ? enabled.skills as string[] : (Array.isArray(merged.resources?.skills) ? merged.resources?.skills as string[] : []));
  const selectedMcps = selected.mcps ?? (Array.isArray(enabled.mcps) ? enabled.mcps as string[] : (Array.isArray(merged.resources?.mcps) ? merged.resources?.mcps as string[] : []));
  const existingSkills = Array.isArray(enabled.skills) ? enabled.skills as string[] : null;
  const existingMcps = Array.isArray(enabled.mcps) ? enabled.mcps as string[] : null;
  const changes: string[] = [];
  if (JSON.stringify(selectedSkills) !== JSON.stringify(existingSkills ?? (Array.isArray(merged.resources?.skills) ? merged.resources?.skills : []))) {
    changes.push(`resources.skills 整体替换：${selectedSkills.join('、') || '无'}`);
  }
  if (JSON.stringify(selectedMcps) !== JSON.stringify(existingMcps ?? (Array.isArray(merged.resources?.mcps) ? merged.resources?.mcps : []))) {
    changes.push(`resources.mcps 整体替换：${selectedMcps.join('、') || '无'}`);
  }
  if (!changes.length) changes.push('资源清单未变化');
  if (document.get('resources') === null || document.get('resources') === undefined) document.setIn(['resources'], document.createNode({}));
  document.setIn(['resources', 'skills'], document.createNode(selectedSkills));
  document.setIn(['resources', 'mcps'], document.createNode(selectedMcps));
  if (settings.skillInstall !== undefined) document.setIn(['resources', 'skillInstall'], document.createNode(settings.skillInstall));
  if (settings.mcpMode !== undefined) document.setIn(['resources', 'mcpMode'], document.createNode(settings.mcpMode));
  if (settings.mcpTargets !== undefined) document.setIn(['resources', 'mcpTargets'], document.createNode(settings.mcpTargets));
  if (settings.agents !== undefined) {
    const currentAgents = current.agents;
    const agentsObject = isRecord(currentAgents) ? currentAgents : {};
    const defaultAgent = typeof agentsObject.default === 'string' && settings.agents.includes(agentsObject.default)
      ? agentsObject.default : settings.agents[0];
    document.setIn(['agents', 'enabled'], document.createNode(settings.agents));
    if (defaultAgent) document.setIn(['agents', 'default'], document.createNode(defaultAgent));
    else document.deleteIn(['agents', 'default']);
  }
  if (settings.flows !== undefined) document.set('flows', document.createNode(settings.flows));
  const content = document.toString({ lineWidth: 120 });
  const config: ResourceConfig = { mcpTargets: [] };
  const preview: ResourceConfigPreview = { path: '.spec/user.yaml', config, selectedResources: { skills: selectedSkills, mcps: selectedMcps }, content, baseline, changes, warnings: [], hash: '' };
  preview.hash = digest({ config, content, baseline });
  return preview;
}

/** 只更新 user.yaml 的 Agent、flow 或资源安装偏好，不重写本机实际可用资源清单。 */
export async function previewUserSettings(root: string, settings: UserSetupSettings): Promise<ResourceConfigPreview> {
  const file = await projectPath(root, '.spec/user.yaml');
  let baseline: string | null;
  try { baseline = await readFile(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') baseline = null;
    else throw error;
  }
  const document = parseDocument(baseline ?? 'version: 2\n', { uniqueKeys: true });
  if (document.errors.length) throw new Error(`无法解析 .spec/user.yaml：${document.errors[0].message}`);
  const current = document.toJS() ?? {};
  if (current.version !== 2) throw new Error('.spec/user.yaml 是旧格式，请先执行 lm-spec init 迁移后保存本机设置');
  const changes: string[] = [];
  const set = (key: string, value: unknown, description: string) => {
    const previous = key === 'resources'
      ? (isRecord(current.resources) ? current.resources : {})[description]
      : current[key];
    if (JSON.stringify(previous) !== JSON.stringify(value)) changes.push(`${description} 已更新`);
    if (key === 'resources') document.setIn(['resources', description], document.createNode(value));
    else document.set(key, document.createNode(value));
  };
  if (settings.agents !== undefined) {
    const currentAgents = isRecord(current.agents) ? current.agents : {};
    const defaultAgent = typeof currentAgents.default === 'string' && settings.agents.includes(currentAgents.default)
      ? currentAgents.default : settings.agents[0];
    if (JSON.stringify(currentAgents.enabled) !== JSON.stringify(settings.agents)) changes.push('Agent 已更新');
    document.setIn(['agents', 'enabled'], document.createNode(settings.agents));
    if (defaultAgent) document.setIn(['agents', 'default'], document.createNode(defaultAgent));
    else document.deleteIn(['agents', 'default']);
  }
  if (settings.flows !== undefined) set('flows', settings.flows, '流程选择');
  if (settings.skillInstall !== undefined) set('resources', settings.skillInstall, 'skillInstall');
  if (settings.mcpMode !== undefined) set('resources', settings.mcpMode, 'mcpMode');
  if (settings.mcpTargets !== undefined) set('resources', settings.mcpTargets, 'mcpTargets');
  if (!changes.length) changes.push('本机设置未变化');
  const content = document.toString({ lineWidth: 120 });
  const config: ResourceConfig = { mcpTargets: settings.mcpTargets ?? [] };
  const preview: ResourceConfigPreview = { path: '.spec/user.yaml', config, selectedResources: { skills: null, mcps: null }, content, baseline, changes, warnings: [], hash: '' };
  preview.hash = digest({ config, content, baseline });
  return preview;
}

/** 按预览写入；预览之后 user.yaml 变化则拒绝，避免覆盖手工修改。 */
export async function applyResourceConfig(root: string, preview: ResourceConfigPreview): Promise<ResourceConfigApplyResult> {
  if (!isRecord(preview) || typeof preview.content !== 'string' || (preview.baseline !== null && typeof preview.baseline !== 'string')) {
    throw new Error('资源配置预览无效，请重新执行 lm-spec setup');
  }
  if (digest({ config: preview.config, content: preview.content, baseline: preview.baseline }) !== preview.hash) {
    throw new Error('资源配置预览已过期或内容变化，请重新执行 lm-spec setup');
  }
  const file = await projectPath(root, '.spec/user.yaml');
  if (preview.baseline === null) {
    await writeFile(file, preview.content, { encoding: 'utf8', flag: 'wx' });
    return { path: '.spec/user.yaml', bytes: Buffer.byteLength(preview.content, 'utf8'), changes: preview.changes };
  }
  const current = await readFile(file, 'utf8');
  if (current !== preview.baseline) throw new Error('.spec/user.yaml 在预览之后已变化，为避免覆盖手工修改未执行写入，请重新预览');
  await writeFile(file, preview.content, 'utf8');
  return { path: '.spec/user.yaml', bytes: Buffer.byteLength(preview.content, 'utf8'), changes: preview.changes };
}

/** 按预览写入 resources.skills/mcps；基线校验与 user-resource-config 相同，避免覆盖手工修改。 */
export async function applyUserResources(root: string, preview: ResourceConfigPreview): Promise<ResourceConfigApplyResult> {
  return applyResourceConfig(root, preview);
}
