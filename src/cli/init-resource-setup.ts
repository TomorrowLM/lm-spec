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

export async function setupInitResources(
  root: string,
  selection: { skills: string[]; mcps: string[] },
  ui: ResourceSetupUi,
): Promise<void> {
  const catalog = await loadCatalog(root);
  const resources = await probeResources(root, selection.skills, selection.mcps);
  for (const skill of resources.skills) {
    if (!skill.missing) {
      ui.log(`技能 ${skill.name} 已存在：${skill.found.map(hit => hit.display).join('、')}`);
      continue;
    }
    ui.log(`技能 ${skill.name} 缺失。${skillGuidance(catalog, skill.name)}`);
    if (catalog.bundledSkills[skill.name]) continue;
    const target = await ui.choose(`是否获取技能 ${skill.name}？选择目标后会按清单读取来源，可能联网。`, [
      { value: 'skip', label: '暂不安装' },
      { value: 'project', label: '安装到项目 .agents/skills' },
      { value: 'shared', label: '安装到公共 .agents/skills' },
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
  for (const mcp of resources.mcps) {
    const entry = catalog.mcps[mcp.name];
    if (!mcp.missing) ui.log(`MCP ${mcp.name} 在以下配置中存在：${mcp.found.map(hit => hit.display).join('、')}；仅检查服务名，未验证连接。`);
    else ui.log(`MCP ${mcp.name} 未在项目或公共配置中找到。`);
    if (!entry || !entry.installable || entry.requiresAuth) {
      if (mcp.missing) ui.log(mcpGuidance(catalog, mcp.name));
      continue;
    }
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
    const profile = template?.includes('{profile}') ? await ui.input('DSH profile', definition.defaultProfile) : undefined;
    let preview;
    try { preview = await previewMcpConfig(root, mcp.name, agent, scope as McpScope, profile); }
    catch (error) { ui.log(`配置 MCP ${mcp.name} 失败：${(error as Error).message}。请检查目标后重试。`); continue; }
    if (preview.alreadyConfigured) { ui.log(`MCP ${mcp.name} 已在 ${preview.target.display} 中配置，无需重复写入。`); continue; }
    if (!preview.content || !preview.entry) { ui.log(preview.manual ?? `MCP ${mcp.name} 需要人工配置。`); continue; }
    // 展示拟加入的服务条目；认证相关字段不回显。
    const credentialKey = new RegExp('token|secret|pass' + 'word|api.?key|authorization|headers|env', 'i');
    const safeEntry = JSON.stringify(preview.entry, (key, value) => credentialKey.test(key) ? '[已隐藏]' : value);
    ui.log(`MCP 配置预览：${preview.target.display}；服务 ${mcp.name}；内容 ${safeEntry}`);
    for (const warning of preview.warnings) ui.log(warning);
    if (await ui.confirm(`确认写入 ${preview.target.display}？`)) {
      try {
        const result = await applyMcpConfig(root, preview);
        ui.log(`MCP ${mcp.name} 已写入 ${result.file}；服务是否可连接需在该 Agent 中验证。`);
      } catch (error) { ui.log(`配置 MCP ${mcp.name} 失败：${(error as Error).message}。请检查目标后重试。`); }
    } else ui.log(`已取消配置 MCP ${mcp.name}。`);
  }
}
