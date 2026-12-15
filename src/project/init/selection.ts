import path from 'node:path';
import { validName, type PlainObject, type FeatureMode } from '../config/index.js';
import { validProfileId } from '../../resources/agents/index.js';
import type { InitSelection, AgentsMdChoice, TemplatesChoice, SkillInstallChoice } from './index.js';
import { DEFAULTS } from './defaults.js';

export function isRecord(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, label: string): PlainObject {
  if (!isRecord(value)) throw new Error(`${label}必须是对象`);
  return value;
}

/** 校验用户给出的项目内相对路径形状；越界检查统一交给 projectPath。 */
function safeRelative(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}必须是非空字符串`);
  const text = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (text.includes('\0') || path.isAbsolute(text) || text.startsWith('/')) throw new Error(`${label}不能使用绝对路径：${value}`);
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') throw new Error(`${label}包含空的路径片段：${value}`);
    if (segment === '..') throw new Error(`${label}不能使用 ..：${value}`);
  }
  return text;
}

function nameList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label}必须是名称列表`);
  const names: string[] = [];
  for (const item of value) { validName(item, label); if (!names.includes(item)) names.push(item); }
  return names;
}

export function assertSelection(selection: unknown): InitSelection {
  const input = object(selection, '初始化选择');
  if (!Array.isArray(input.flows) || !input.flows.length) throw new Error('flows 必须是非空的流程名称列表');
  const flows = nameList(input.flows, 'flows 中的流程名称');
  validName(input.defaultFlow, '默认流程');
  if (!flows.includes(input.defaultFlow)) throw new Error(`默认流程 ${input.defaultFlow} 必须包含在 flows 中`);
  if (input.featuresMode !== 'page' && input.featuresMode !== 'module') throw new Error('featuresMode 只能是 page 或 module');
  const agentsMd = (input.agentsMd ?? 'inject') as AgentsMdChoice;
  if (!['inject', 'skip'].includes(agentsMd)) throw new Error("agentsMd 只能是 'inject' 或 'skip'");
  const templates = (input.templates ?? 'copy') as TemplatesChoice;
  if (!['copy', 'skip'].includes(templates)) throw new Error("templates 只能是 'copy' 或 'skip'");
  const skillInstall = (input.skillInstall ?? 'project') as SkillInstallChoice;
  if (!['project', 'shared', 'skip'].includes(skillInstall)) throw new Error("skillInstall 只能是 'project'、'shared' 或 'skip'");
  const docsRoot = input.docsRoot === undefined ? DEFAULTS.docsRoot : safeRelative(input.docsRoot, 'docsRoot');
  const pageSourceRoot = input.pageSourceRoot === undefined ? undefined : safeRelative(input.pageSourceRoot, 'pageSourceRoot');
  if (pageSourceRoot !== undefined && input.featuresMode !== 'page') throw new Error('pageSourceRoot 仅在 featuresMode 为 page 时使用');
  const selected = input.selectedResources === undefined ? undefined : object(input.selectedResources, 'selectedResources');
  const mcpMode = (input.mcpMode ?? 'local') as 'gateway' | 'local';
  if (!['gateway', 'local'].includes(mcpMode)) throw new Error("mcpMode 只能是 'gateway' 或 'local'");
  let mcpTargets: { agent: string; scope: 'project' | 'shared'; profile?: string }[] | undefined;
  if (input.mcpTargets !== undefined) {
    if (!Array.isArray(input.mcpTargets)) throw new Error('mcpTargets 必须是列表');
    mcpTargets = input.mcpTargets.map(item => {
      const target = object(item, 'mcpTargets 中的目标');
      validName(target.agent, 'mcpTargets 的 agent');
      if (target.scope !== 'project' && target.scope !== 'shared') throw new Error("mcpTargets 的 scope 只能是 'project' 或 'shared'");
      // DSH profile 名称按宿主清单校验；VS Code Copilot 用户级配置会展开到全部 profile。
      if (target.profile !== undefined && target.profile !== 'default') validProfileId(target.profile);
      return { agent: target.agent, scope: target.scope as 'project' | 'shared', ...(target.profile !== undefined ? { profile: target.profile as string } : {}) };
    });
  }
  const selectedResources = selected ? {
    skills: nameList(selected.skills, 'selectedResources.skills'),
    mcps: nameList(selected.mcps, 'selectedResources.mcps'),
  } : undefined;
  return {
    flows,
    defaultFlow: input.defaultFlow,
    agents: input.agents === undefined ? [] : nameList(input.agents, 'agents 中的 Agent 名称'),
    skills: selectedResources?.skills ?? nameList(input.skills ?? [], 'skills 中的技能名称'),
    mcps: selectedResources?.mcps ?? nameList(input.mcps ?? [], 'mcps 中的 MCP 名称'),
    featuresMode: input.featuresMode as FeatureMode,
    docsRoot,
    agentsMd,
    templates,
    skillInstall,
    ...(selectedResources ? { selectedResources } : {}),
    ...(pageSourceRoot !== undefined ? { pageSourceRoot } : {}),
    mcpMode,
    ...(mcpTargets?.length ? { mcpTargets } : {}),
  };
}

