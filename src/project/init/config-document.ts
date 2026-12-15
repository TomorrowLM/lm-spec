import { stringify } from 'yaml';
import type { PlainObject } from '../config/index.js';
import type { InitSelection, InitPreview } from './index.js';
import { DEFAULTS } from './defaults.js';
import { mergeProjectSettings, normalizeProjectSettings } from '../config/project-settings.js';

export function configDocument(selection: InitSelection, _variables: PlainObject = {}, resources: PlainObject = { skills: [], mcps: [] }, flowResources: InitPreview['flowResources'] = {}): PlainObject {
  return {
    // 团队共享流程需求；不记录某台机器的 Agent、MCP 目标或已安装资源。
    version: 2,
    flows: { enabled: selection.flows, default: selection.defaultFlow },
    features: { mode: selection.featuresMode },
    resources: { skills: resources.skills ?? [], mcps: resources.mcps ?? [] },
    flowResources,
  };
}

/** 项目共享变量与输出路径；与流程需求分文件存放，模板切换不改写这些路径。 */
export function projectDocument(selection: InitSelection, settings: PlainObject = {}, bundledDefaults: PlainObject = {}): PlainObject {
  const pageSourceRoot = selection.pageSourceRoot ?? DEFAULTS.pageSourceRoot;
  const defaults: PlainObject = {
    version: 1,
    variables: {},
    output: {
      root: selection.docsRoot,
      features: {
        dir: DEFAULTS.featuresDir,
        overview: DEFAULTS.overview,
        pageSourceRoot,
        page: DEFAULTS.page,
        module: DEFAULTS.module,
        feature: DEFAULTS.feature,
        // 页面注册表：路由与设计文档的索引。entry 是条目格式约定（key 为页面标识），
        // 占位符由执行时上下文代入；children 与 entry 同结构递归。
        registry: {
          file: 'pages.yaml',
          entry: {
            title: '{pageTitle}',
            path: '{routePath}',
            description: '{description}',
            design: [{ title: '{designTitle}', path: '{designDir}' }],
          },
        },
      },
      design: {
        dir: DEFAULTS.designsDir,
        folder: '{date}-{slug}-design',
        entry: 'index.md',
        tasksDir: 'tasks',
        ledger: 'tasks.json',
        results: 'results/{taskId}.md',
        reworks: 'reworks/{taskId}/iteration-{attempt}.md',
        evidence: 'evidence/{nodeId}.md',
      },
    },
    templates: { dir: DEFAULTS.templatesDir },
  };
  const merged = mergeProjectSettings(defaults, bundledDefaults, settings);
  // init 的显式选择是本次初始化输入；其他变量和路径保留项目已有定制。
  merged.output = { ...(merged.output ?? {}), root: selection.docsRoot };
  merged.output.features = { ...(merged.output.features ?? {}) };
  if (selection.pageSourceRoot !== undefined || !merged.output.features.pageSourceRoot) {
    merged.output.features.pageSourceRoot = pageSourceRoot;
  }
  return normalizeProjectSettings(merged);
}

/**
 * 个人覆盖层 user.yaml（带注释头）：同名键覆盖 .spec/config.yaml，未写的沿用公共值。
 * config.yaml 保存团队推荐资源与 flowResources；本机可用清单写入 user.yaml 的 resources.skills/mcps。
 */
export function userDocument(
  resources?: { skills: string[]; mcps: string[] },
  base?: PlainObject,
  preferences?: { agents?: string[]; flows?: { enabled: string[]; default: string }; skillInstall?: 'project' | 'shared'; mcpMode?: 'gateway' | 'local'; mcpTargets?: { agent: string; scope: string; profile?: string }[] },
): string {
  if (base) {
    const migrated = { ...base };
    delete migrated.initialization;
    const previousResources = migrated.resources && typeof migrated.resources === 'object' && !Array.isArray(migrated.resources)
      ? migrated.resources as PlainObject
      : {};
    migrated.version = 2;
    if (preferences?.flows) migrated.flows = preferences.flows;
    migrated.resources = {
      ...previousResources,
      ...(resources ? { skills: resources.skills, mcps: resources.mcps } : {}),
      ...(preferences?.skillInstall ? { skillInstall: preferences.skillInstall } : {}),
      ...(preferences?.mcpMode ? { mcpMode: preferences.mcpMode } : {}),
      ...(preferences?.mcpTargets ? { mcpTargets: preferences.mcpTargets } : {}),
    };
    if (preferences?.agents) {
      const previousAgents = Array.isArray(migrated.agents)
        ? { enabled: migrated.agents, default: migrated.agents[0] }
        : migrated.agents && typeof migrated.agents === 'object' && !Array.isArray(migrated.agents) ? migrated.agents as PlainObject : {};
      const defaultAgent = typeof previousAgents.default === 'string' && preferences.agents.includes(previousAgents.default)
        ? previousAgents.default : preferences.agents[0];
      migrated.agents = { ...previousAgents, enabled: preferences.agents, ...(defaultAgent ? { default: defaultAgent } : {}) };
    }
    return [
      '# lm-spec 个人配置层：Agent 选择、本机资源状态与个人流程覆盖，不进 Git。',
      '# resources.skills/mcps 由 setup 按本机可用情况同步。',
      stringify(migrated, { lineWidth: 0, indent: 2 }).trimEnd(),
    ].join('\n');
  }
  return [
    '# lm-spec 个人配置层：同名键覆盖团队默认，未写的沿用公共值。',
    '# 本文件属于个人定制，不进 Git（init 已把 .spec/user.yaml 加入 .gitignore）。',
    '# agents 与 resources.* 中的 MCP 目标、接入方式和安装位置属于本机；skills/mcps 记录本机实际可用资源。',
    '',
    stringify({
      version: 2,
      ...(preferences?.agents ? { agents: { enabled: preferences.agents, ...(preferences.agents[0] ? { default: preferences.agents[0] } : {}) } } : {}),
      ...(preferences?.flows ? { flows: preferences.flows } : {}),
      ...(resources || preferences ? { resources: {
        ...(resources ? { skills: resources.skills, mcps: resources.mcps } : {}),
        ...(preferences?.skillInstall ? { skillInstall: preferences.skillInstall } : {}),
        ...(preferences?.mcpMode ? { mcpMode: preferences.mcpMode } : {}),
        ...(preferences?.mcpTargets ? { mcpTargets: preferences.mcpTargets } : {}),
      } } : {}),
    }, { lineWidth: 0, indent: 2 }).trimEnd(),
  ].join('\n');
}

