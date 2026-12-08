import { loadAgents } from '../resources/agents.js';
import { loadCatalog, mcpGuidance, skillGuidance } from '../resources/catalog.js';
import { probeResources } from '../resources/index.js';
import { applySkillInstall, previewSkillInstall, type SkillInstallTarget } from '../resources/install.js';
import { applyMcpConfig, previewMcpConfig, type McpScope } from '../resources/mcp-config.js';

export interface ResourceSetupUi {
  choose(prompt: string, options: { value: string; label: string }[]): Promise<string>;
  confirm(prompt: string): Promise<boolean>;
  input(prompt: string, defaultValue?: string): Promise<string>;
  log(message: string): void;
}

/** 向导预先确认的 MCP 配置目标；一条 MCP 可同时写到多个 Agent 工具。 */
export interface AgentTarget {
  agent: string;
  scope: McpScope;
  profile?: string;
}

/** 一条多 Agent MCP 配置预览及其应用结果。 */
export interface AgentResourcePlanEntry {
  target: { agent: string; scope: McpScope };
  preview: Awaited<ReturnType<typeof previewMcpConfig>>;
  result: Awaited<ReturnType<typeof applyMcpConfig>> | null;
}

/** 批量配置计划：预览阶段不写文件；apply 才逐个写目标配置。 */
export interface AgentResourcePlan {
  entries: AgentResourcePlanEntry[];
}

export async function setupInitResources(
  root: string,
  selection: { skills: string[]; mcps: string[]; copilotProfile?: string; agentTargets?: AgentTarget[]; skillTarget?: SkillInstallTarget; mcpMode?: 'gateway' | 'local' },
  ui: ResourceSetupUi,
): Promise<void> {
  const catalog = await loadCatalog(root);
  const resources = await probeResources(root, selection.skills, selection.mcps, { copilotProfile: selection.copilotProfile, mcpMode: selection.mcpMode ?? 'local' });
  for (const skill of resources.skills) {
    if (!skill.missing) {
      ui.log(`技能 ${skill.name} 已存在：${skill.found.map(hit => hit.display).join('、')}`);
      continue;
    }
    ui.log(`技能 ${skill.name} 缺失。${skillGuidance(catalog, skill.name)}`);
    if (catalog.bundledSkills[skill.name]) continue;
    // 技能安装位置由向导统一选择；这里只保留“是否安装”的决定。
    const target = selection.skillTarget ?? await ui.choose(`是否获取技能 ${skill.name}？选择目标后会按清单读取来源，可能联网。`, [
      { value: 'skip', label: '暂不安装' },
      { value: 'project', label: '安装到项目 .agents/skills (project)' },
      { value: 'shared', label: '安装到公共 .agents/skills (shared)' },
    ]);
    if (target === 'skip') { ui.log(`已跳过技能 ${skill.name}；不可用的资源不会加入新流程。`); continue; }
    if (target !== 'project' && target !== 'shared') throw new Error(`未知技能安装目标：${target}`);
    let preview;
    try { preview = await previewSkillInstall(root, skill.name, target as SkillInstallTarget); }
    catch (error) {
      ui.log(`技能 ${skill.name} 获取失败：${(error as Error).message}。请检查来源后重试。`);
      continue;
    }
    ui.log(`技能安装预览：${preview.source.display} → ${preview.targetDir}；新增 ${preview.files.map(file => file.path).join('、') || '无'}；保留 ${preview.skipped.join('、') || '无'}。`);
    for (const warning of preview.warnings) ui.log(warning);
    if (await ui.confirm(`确认安装技能 ${skill.name}？`)) {
      try {
        const result = await applySkillInstall(root, preview);
        ui.log(`技能 ${skill.name} 已安装到 ${result.targetDir}。`);
      } catch (error) { ui.log(`技能 ${skill.name} 安装失败：${(error as Error).message}。请检查目标后重试。`); }
    } else ui.log(`已取消安装技能 ${skill.name}。`);
  }

  const registry = await loadAgents(root);
  const credentialKey = new RegExp('token|secret|pass' + 'word|api.?key|authorization|headers|env', 'i');
  const safeEntry = (entry: Awaited<ReturnType<typeof previewMcpConfig>>['entry']): string =>
    JSON.stringify(entry, (key, value) => credentialKey.test(key) ? '[已隐藏]' : value);
  const configureWithTargets = async (name: string, targets: AgentTarget[]): Promise<void> => {
    const plan = await previewAgentResources(root, [name], targets);
    for (const item of plan.entries) {
      const preview = item.preview;
      if (preview.alreadyConfigured) {
        ui.log(`MCP ${name} 已在 ${preview.target.display} 中配置，无需重复写入。`);
        continue;
      }
      if (!preview.content || !preview.entry) {
        ui.log(preview.manual ?? `MCP ${name} 需要人工配置。`);
        continue;
      }
      // 展示拟加入的服务条目；认证相关字段不回显。
      ui.log(`MCP 配置预览：${preview.target.display}；服务 ${name}；内容 ${safeEntry(preview.entry)}`);
      for (const warning of preview.warnings) ui.log(warning);
      if (await ui.confirm(`确认写入 ${preview.target.display}？`)) {
        try {
          const result = await applyMcpConfig(root, preview);
          ui.log(`MCP ${name} 已写入 ${result.file}；服务是否可连接需在该 Agent 中验证。`);
        } catch (error) { ui.log(`配置 MCP ${name} 失败：${(error as Error).message}。请检查目标后重试。`); }
      } else ui.log(`已取消写入 ${preview.target.display}。`);
    }
  };

  // gateway 模式：宿主只写一条 lm-spec 聚合网关，各 MCP 经网关代理；凭据状态只提示。
  if (selection.mcpMode === 'gateway') {
    const { credentialStatuses } = await import('../credentials/index.js');
    const statuses = await credentialStatuses(catalog);
    let needsGateway = false;
    for (const mcp of resources.mcps) {
      const entry = catalog.mcps[mcp.name];
      if (entry?.proxy) {
        needsGateway = true;
        const status = statuses.find(item => item.name === mcp.name);
        if (status && !status.ready) ui.log(`MCP ${mcp.name} 经 lm-spec 网关接入；缺少凭据 ${status.keys.filter(k => k.source === 'missing').map(k => k.key).join('、')}，初始化后执行 lm-spec credentials login ${mcp.name}。`);
        else ui.log(`MCP ${mcp.name} 经 lm-spec 网关接入${status ? '，凭据已就绪' : ''}。`);
        continue;
      }
      if (mcp.found.length) { ui.log(`MCP ${mcp.name} 在以下配置中存在：${mcp.found.map(hit => hit.display).join('、')}；仅检查服务名，未验证连接。`); continue; }
      ui.log(`MCP ${mcp.name} 未在项目或公共配置中找到。${mcpGuidance(catalog, mcp.name, 'gateway')}`);
    }
    if (needsGateway) {
      const targets = selection.agentTargets ?? [];
      if (targets.length) await configureWithTargets('lm-spec', targets);
      else ui.log('未选择 Agent 工具；宿主稍后可用 lm-spec setup 补写 lm-spec 网关服务。');
    }
    return;
  }

  // local 模式（默认）：沿用之前的逻辑，逐个 MCP 探测宿主配置并按需写入。
  for (const mcp of resources.mcps) {
    const entry = catalog.mcps[mcp.name];
    if (selection.agentTargets) {
      if (mcp.found.length) ui.log(`MCP ${mcp.name} 在以下配置中存在：${mcp.found.map(hit => hit.display).join('、')}；仅检查服务名，未验证连接。`);
      else ui.log(`MCP ${mcp.name} 未在项目或公共配置中找到。`);
      await configureWithTargets(mcp.name, selection.agentTargets);
      continue;
    }
    if (selection.copilotProfile !== undefined && mcp.found.length) {
      ui.log(`MCP ${mcp.name} 在以下配置中存在：${mcp.found.map(hit => hit.display).join('、')}；仅检查服务名，未验证连接。`);
      continue;
    }
    ui.log(`MCP ${mcp.name} 未在项目或公共配置中找到。`);
    if (!entry || !entry.installable || entry.requiresAuth) { ui.log(mcpGuidance(catalog, mcp.name)); continue; }
    const action = await ui.choose(`是否为指定 Agent 配置 MCP ${mcp.name}？`, [
      { value: 'skip', label: '暂不配置' },
      { value: 'configure', label: '选择 Agent 与配置位置' },
    ]);
    if (action === 'skip') { ui.log(`已跳过 MCP ${mcp.name}；不可用的资源不会加入新流程。`); continue; }
    if (action !== 'configure') throw new Error(`未知 MCP 配置操作：${action}`);
    const agents = Object.values(registry.agents);
    if (!agents.length) { ui.log('宿主清单没有可用 Agent，请先检查 agents.yaml。'); continue; }
    const agent = await ui.choose(`选择 MCP ${mcp.name} 使用的 Agent`, agents.map(item => ({ value: item.id, label: item.display })));
    const definition = registry.agents[agent];
    if (!definition) throw new Error(`宿主清单中没有 Agent ${agent}`);
    const scopes = [
      ...(definition.project ? [{ value: 'project', label: '项目配置' }] : []),
      ...(definition.shared ? [{ value: 'shared', label: '公共配置' }] : []),
    ];
    const scope = await ui.choose(`选择 ${definition.display} 的配置位置`, scopes);
    if (scope !== 'project' && scope !== 'shared') throw new Error(`未知 MCP 配置位置：${scope}`);
    const template = scope === 'project' ? definition.project : definition.shared;
    const profile = agent === 'copilot' && scope === 'shared' && selection.copilotProfile
      ? selection.copilotProfile
      : template?.includes('{profile}') ? await ui.input('DSH profile', definition.defaultProfile) : undefined;
    if (selection.copilotProfile !== undefined && agent !== 'copilot') ui.log('该配置不属于选定的 VS Code profile，无法满足本次流程的资源检测。');
    let preview;
    try { preview = await previewMcpConfig(root, mcp.name, agent, scope as McpScope, profile); }
    catch (error) { ui.log(`配置 MCP ${mcp.name} 失败：${(error as Error).message}。请检查目标后重试。`); continue; }
    if (preview.alreadyConfigured) { ui.log(`MCP ${mcp.name} 已在 ${preview.target.display} 中配置，无需重复写入。`); continue; }
    if (!preview.content || !preview.entry) { ui.log(preview.manual ?? `MCP ${mcp.name} 需要人工配置。`); continue; }
    ui.log(`MCP 配置预览：${preview.target.display}；服务 ${mcp.name}；内容 ${safeEntry(preview.entry)}`);
    for (const warning of preview.warnings) ui.log(warning);
    if (await ui.confirm(`确认写入 ${preview.target.display}？`)) {
      try {
        const result = await applyMcpConfig(root, preview);
        ui.log(`MCP ${mcp.name} 已写入 ${result.file}；服务是否可连接需在该 Agent 中验证。`);
      } catch (error) { ui.log(`配置 MCP ${mcp.name} 失败：${(error as Error).message}。请检查目标后重试。`); }
    } else ui.log(`已取消配置 MCP ${mcp.name}。`);
  }
}

/**
 * 为多个 Agent 生成 MCP 配置预览；已有同名服务不覆盖。
 * 无法自动生成的条目保留 preview 中的 manual 说明，apply 时报告原因。
 */
export async function previewAgentResources(
  root: string,
  mcps: string[],
  targets: { agent: string; scope: McpScope; profile?: string }[],
): Promise<AgentResourcePlan> {
  const validTargets = targets.map(target => {
    if (target.scope !== 'project' && target.scope !== 'shared') throw new Error(`MCP 配置位置只能是 'project' 或 'shared'`);
    return target;
  });
  const entries: AgentResourcePlanEntry[] = [];
  for (const mcp of mcps) {
    for (const target of validTargets) {
      const preview = await previewMcpConfig(root, mcp, target.agent, target.scope, target.profile);
      entries.push({ target: { agent: target.agent, scope: target.scope }, preview, result: null });
    }
  }
  return { entries };
}

/** 按预览逐项写配置；已有服务、无法生成或预览过期的条目不写入。 */
export async function applyAgentResources(
  root: string,
  plan: AgentResourcePlan,
): Promise<AgentResourcePlan> {
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.entries)) throw new Error('MCP 配置计划无效，请重新预览');
  const applied: AgentResourcePlanEntry[] = [];
  for (const entry of plan.entries) {
    if (!entry?.preview || typeof entry.preview !== 'object') throw new Error('MCP 配置计划缺少预览，请重新预览');
    if (entry.preview.alreadyConfigured || !entry.preview.content) {
      applied.push({ ...entry, result: null });
      continue;
    }
    const result = await applyMcpConfig(root, entry.preview);
    applied.push({ ...entry, preview: { ...entry.preview, alreadyConfigured: true, content: null, baseline: result.bytes > 0 ? entry.preview.content : entry.preview.baseline }, result });
  }
  return { entries: applied };
}
