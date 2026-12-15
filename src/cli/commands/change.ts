import { copyFile, mkdir, readFile, writeFile, constants } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { loadAgents } from '../../resources/agents/index.js';
import { listFlowTemplates, packageRoot, projectPath, type PlainObject } from '../../project/config/index.js';
import { loadProjectContext } from '../../documents/design/context.js';
import { applyResourceConfig, previewUserSettings } from '../../project/config/user-resources.js';
import { collectFlowResources } from '../../project/sync/index.js';
import { commandSetup } from './project.js';
import { flagValue, hasFlag, type ParsedArgs } from '../args.js';
import { output } from '../shared.js';
import { WizardCancel, type WizardIO } from '../wizard/engine.js';
import { createTuiIO } from '../wizard/tui.js';

function parseNames(value: string | undefined, label: string): string[] | undefined {
  if (value === undefined) return undefined;
  const values = value.split(',').map(item => item.trim()).filter(Boolean);
  if (!values.length || new Set(values).size !== values.length) throw new Error(`${label} 必须是非空且不重复的逗号分隔列表`);
  return values;
}

/** Change this workstation's personal flow and Agent selection, then reconcile its resources. */
export async function commandChangeUser(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await loadProjectContext(root);
  const templates = await listFlowTemplates(root);
  if (!templates.length) throw new Error('没有可用流程模板');
  const names = templates.map(item => item.name);
  const agents = await loadAgents(root);
  let enabled = parseNames(flagValue(parsed.flags, 'flows'), '--flows');
  let defaultFlow = flagValue(parsed.flags, 'default-flow');
  const selectedAgents = parseNames(flagValue(parsed.flags, 'agents') ?? flagValue(parsed.flags, 'agent'), '--agents');
  let io: (WizardIO & { close(): void }) | undefined;
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  try {
    if (interactive && enabled === undefined) {
      io = createTuiIO(root, { stepIndex: 1, stepTotal: 1, title: '本机配置' });
      enabled = await io.multi('选择本机启用的流程模板（可多选）', names, context.config.flows.enabled);
      if (!enabled.length) throw new Error('至少选择一个流程模板');
      defaultFlow = enabled.length === 1
        ? enabled[0]
        : await io.choose('选择本机默认流程', enabled.map(name => ({ value: name, label: templates.find(item => item.name === name)?.title ?? name })));
    }
    const selectedFlows = enabled ?? context.config.flows.enabled;
    const selectedDefault = defaultFlow ?? (selectedFlows.includes(context.config.flows.default) ? context.config.flows.default : selectedFlows[0]);
    const invalid = selectedFlows.filter(name => !names.includes(name));
    if (invalid.length) throw new Error(`不存在流程模板：${invalid.join('、')}；可选：${names.join('、')}`);
    if (!selectedFlows.length || !selectedFlows.includes(selectedDefault)) throw new Error(`默认流程 ${selectedDefault} 必须属于启用流程`);
    if (selectedAgents) {
      const invalidAgents = selectedAgents.filter(agent => !agents.agents[agent]);
      if (!selectedAgents.length || invalidAgents.length) throw new Error(`Agent 无效：${invalidAgents.join('、') || '至少选择一个 Agent'}；可选：${Object.keys(agents.agents).join('、')}`);
    }
    if (!interactive && flagValue(parsed.flags, 'flows') === undefined && flagValue(parsed.flags, 'default-flow') === undefined && !selectedAgents) {
      throw new Error('非交互模式请指定 --flows、--agents 或 --default-flow');
    }

    const settings = {
      ...(flagValue(parsed.flags, 'flows') !== undefined || flagValue(parsed.flags, 'default-flow') !== undefined || interactive
        ? { flows: { enabled: selectedFlows, default: selectedDefault } }
        : {}),
      ...(selectedAgents ? { agents: selectedAgents } : {}),
    };
    const preview = await previewUserSettings(root, settings);
    if (hasFlag(parsed.flags, 'preview')) {
      output({ message: '本机配置切换预览（未写入）', path: preview.path, changes: preview.changes, teamConfigChanged: false, content: preview.content });
      return;
    }
    await applyResourceConfig(root, preview);
    io?.log(`本机选择已更新：流程 ${selectedFlows.join('、')}（默认 ${selectedDefault}）${selectedAgents ? `；Agent ${selectedAgents.join('、')}` : ''}`);
    const setupFlags = { ...parsed.flags };
    delete setupFlags['agents'];
    delete setupFlags['agent'];
    delete setupFlags['flows'];
    delete setupFlags['default-flow'];
    // setup reads the saved Agent choice; in a TTY it can still confirm Agent targets and MCP locations.
    if (!interactive) setupFlags['no-prompt'] = true;
    await commandSetup(root, { positional: [], flags: setupFlags });
  } catch (error) {
    if (error instanceof WizardCancel) { io?.log('已取消本机配置切换。'); return; }
    throw error;
  } finally {
    io?.close();
  }
}

interface GlobalChangePreview {
  path: '.spec/config.yaml';
  content: string;
  baseline: string;
  flows: string[];
  defaultFlow: string;
  recommendedAgent?: string;
  resources: { skills: string[]; mcps: string[] };
  flowFilesToCreate: { name: string; source: string; target: string }[];
  changes: string[];
}

function resourceNames(entry: unknown, kind: 'skills' | 'mcp'): string[] {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return [];
  const nodes = (entry as PlainObject).nodes;
  if (!nodes || typeof nodes !== 'object' || Array.isArray(nodes)) return [];
  const values: string[] = [];
  for (const node of Object.values(nodes as PlainObject)) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) continue;
    const list = (node as PlainObject)[kind];
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      const name = typeof item === 'string' ? item : item && typeof item === 'object' ? (item as PlainObject)[kind === 'skills' ? 'name' : 'server'] : undefined;
      if (typeof name === 'string' && name && !values.includes(name)) values.push(name);
    }
  }
  return values;
}

function mergeFlowResources(previous: unknown, next: PlainObject): PlainObject {
  const old = previous && typeof previous === 'object' && !Array.isArray(previous) ? previous as PlainObject : {};
  const oldNodes = old.nodes && typeof old.nodes === 'object' && !Array.isArray(old.nodes) ? old.nodes as PlainObject : {};
  const nodes: PlainObject = {};
  const nextNodes = next.nodes && typeof next.nodes === 'object' && !Array.isArray(next.nodes) ? next.nodes as PlainObject : {};
  for (const [nodeId, value] of Object.entries(nextNodes)) {
    const current = value && typeof value === 'object' && !Array.isArray(value) ? value as PlainObject : {};
    const prior = oldNodes[nodeId] && typeof oldNodes[nodeId] === 'object' && !Array.isArray(oldNodes[nodeId]) ? oldNodes[nodeId] as PlainObject : {};
    const skills = (current.skills as unknown[] ?? []).map(item => {
      const name = typeof item === 'string' ? item : item && typeof item === 'object' ? (item as PlainObject).name : undefined;
      const oldItem = Array.isArray(prior.skills) ? prior.skills.find(candidate => candidate && typeof candidate === 'object' && (candidate as PlainObject).name === name) : undefined;
      return oldItem && item && typeof item === 'object' ? { ...(oldItem as PlainObject), ...(item as PlainObject) } : oldItem ?? item;
    });
    const mcps = (current.mcp as unknown[] ?? []).map(item => {
      const name = typeof item === 'string' ? item : item && typeof item === 'object' ? (item as PlainObject).server : undefined;
      const oldItem = Array.isArray(prior.mcp) ? prior.mcp.find(candidate => candidate && typeof candidate === 'object' && (candidate as PlainObject).server === name) : undefined;
      return oldItem && item && typeof item === 'object' ? { ...(oldItem as PlainObject), ...(item as PlainObject) } : oldItem ?? item;
    });
    const available = new Set([...skills.map(item => typeof item === 'string' ? item : (item as PlainObject)?.name), ...mcps.map(item => typeof item === 'string' ? item : (item as PlainObject)?.server)]);
    const instructions = Array.isArray(current.resourceInstructions) ? current.resourceInstructions : Array.isArray(prior.resourceInstructions) ? prior.resourceInstructions : [];
    nodes[nodeId] = { ...prior, ...current, skills, mcp: mcps, resourceInstructions: instructions.filter(item => item && typeof item === 'object' && available.has((item as PlainObject).resource)) };
  }
  return { ...old, ...next, nodes };
}

async function previewGlobalChange(root: string, parsed: ParsedArgs): Promise<GlobalChangePreview> {
  const configFile = await projectPath(root, '.spec/config.yaml');
  const baseline = await readFile(configFile, 'utf8');
  const document = parseDocument(baseline, { uniqueKeys: true });
  if (document.errors.length) throw new Error(`无法解析 .spec/config.yaml：${document.errors[0].message}`);
  const config = document.toJS() as PlainObject;
  if (!config || typeof config !== 'object' || Array.isArray(config) || config.version !== 2) throw new Error('.spec/config.yaml 必须是 version: 2 格式');
  const currentFlows = config.flows as PlainObject | undefined;
  if (!currentFlows || !Array.isArray(currentFlows.enabled) || !currentFlows.enabled.length || typeof currentFlows.default !== 'string') throw new Error('.spec/config.yaml 的 flows 配置无效');
  const templates = await listFlowTemplates(root);
  const names = templates.map(template => template.name);
  let enabled = parseNames(flagValue(parsed.flags, 'flows'), '--flows');
  let defaultFlow = flagValue(parsed.flags, 'default-flow');
  let recommendedAgent = flagValue(parsed.flags, 'agent');
  const registry = await loadAgents(root);
  let io: (WizardIO & { close(): void }) | undefined;
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !hasFlag(parsed.flags, 'no-prompt'));
  try {
    if (interactive) {
      io = createTuiIO(root, { stepIndex: 1, stepTotal: 3, title: '团队默认配置' });
      if (enabled === undefined) enabled = await io.multi('选择团队启用的流程模板（可多选）', names, currentFlows.enabled as string[]);
      if (!enabled.length) throw new Error('至少选择一个流程模板');
      if (defaultFlow === undefined) {
        defaultFlow = enabled.length === 1 ? enabled[0] : await io.choose('选择团队默认流程', enabled.map(name => ({ value: name, label: templates.find(item => item.name === name)?.title ?? name })));
      }
      if (recommendedAgent === undefined) {
        const agents = Object.keys(registry.agents);
        const existing = typeof (config.agents as PlainObject | undefined)?.recommended === 'string' ? String((config.agents as PlainObject).recommended) : '';
        const options = [{ value: '', label: '不设置推荐 Agent' }, ...agents.map(id => ({ value: id, label: id }))];
        const currentIndex = options.findIndex(item => item.value === existing);
        if (currentIndex > 0) options.unshift(...options.splice(currentIndex, 1));
        io.beginStep?.(3, 3, '推荐 Agent');
        recommendedAgent = await io.choose('选择团队推荐 Agent（每台机器仍可在 user.yaml 覆盖）', options);
      }
    }

    const selectedFlows = enabled ?? currentFlows.enabled as string[];
    const selectedDefault = defaultFlow ?? (selectedFlows.includes(currentFlows.default) ? currentFlows.default : selectedFlows[0]);
    const invalid = selectedFlows.filter(name => !names.includes(name));
    if (invalid.length) throw new Error(`不存在流程模板：${invalid.join('、')}；可选：${names.join('、')}`);
    if (!selectedFlows.length || !selectedFlows.includes(selectedDefault)) throw new Error(`默认流程 ${selectedDefault} 必须属于启用流程`);
    if (recommendedAgent !== undefined && recommendedAgent !== '' && !registry.agents[recommendedAgent]) throw new Error(`推荐 Agent 无效：${recommendedAgent}；可选：${Object.keys(registry.agents).join('、')}`);

    const flowScan = await collectFlowResources(root, selectedFlows, (config.variables ?? {}) as PlainObject);
    const oldFlowResources = config.flowResources && typeof config.flowResources === 'object' && !Array.isArray(config.flowResources) ? config.flowResources as PlainObject : {};
    const oldSkills = new Set<string>(); const oldMcps = new Set<string>();
    for (const name of currentFlows.enabled as string[]) {
      for (const resource of resourceNames(oldFlowResources[name], 'skills')) oldSkills.add(resource);
      for (const resource of resourceNames(oldFlowResources[name], 'mcp')) oldMcps.add(resource);
    }
    const teamResources = config.resources && typeof config.resources === 'object' && !Array.isArray(config.resources) ? config.resources as PlainObject : {};
    const manualSkills = (Array.isArray(teamResources.skills) ? teamResources.skills : []).filter((name): name is string => typeof name === 'string' && !oldSkills.has(name));
    const manualMcps = (Array.isArray(teamResources.mcps) ? teamResources.mcps : []).filter((name): name is string => typeof name === 'string' && !oldMcps.has(name));
    const flowSkills = [...new Set(selectedFlows.flatMap(name => resourceNames(flowScan.flowResources[name], 'skills')))];
    const flowMcps = [...new Set(selectedFlows.flatMap(name => resourceNames(flowScan.flowResources[name], 'mcp')))];
    const resources = { skills: [...new Set([...manualSkills, ...flowSkills])], mcps: [...new Set([...manualMcps, ...flowMcps])] };

    document.setIn(['flows'], document.createNode({ enabled: selectedFlows, default: selectedDefault }));
    document.setIn(['resources', 'skills'], document.createNode(resources.skills));
    document.setIn(['resources', 'mcps'], document.createNode(resources.mcps));
    const mergedFlowResources: PlainObject = { ...oldFlowResources };
    for (const name of selectedFlows) mergedFlowResources[name] = mergeFlowResources(oldFlowResources[name], flowScan.flowResources[name]);
    document.setIn(['flowResources'], document.createNode(mergedFlowResources));
    if (recommendedAgent === '') {
      const agents = config.agents && typeof config.agents === 'object' && !Array.isArray(config.agents) ? { ...(config.agents as PlainObject) } : {};
      delete agents.recommended;
      if (Object.keys(agents).length) document.setIn(['agents'], document.createNode(agents));
      else document.deleteIn(['agents']);
    } else if (recommendedAgent !== undefined) document.setIn(['agents', 'recommended'], document.createNode(recommendedAgent));

    const flowFilesToCreate: GlobalChangePreview['flowFilesToCreate'] = [];
    for (const name of selectedFlows) {
      const template = templates.find(item => item.name === name)!;
      if (template.source !== 'builtin') continue;
      const target = `.spec/flows/${name}.yaml`;
      let exists = true;
      try { await readFile(await projectPath(root, target)); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false; else throw error; }
      if (!exists) flowFilesToCreate.push({ name, source: path.join(packageRoot, 'assets', 'flows', `${name}.yaml`), target });
    }
    const changes = [`团队流程：${(currentFlows.enabled as string[]).join('、')} → ${selectedFlows.join('、')}`, `团队默认流程：${currentFlows.default} → ${selectedDefault}`, `团队技能：${(Array.isArray(teamResources.skills) ? teamResources.skills : []).join('、') || '无'} → ${resources.skills.join('、') || '无'}`, `团队 MCP：${(Array.isArray(teamResources.mcps) ? teamResources.mcps : []).join('、') || '无'} → ${resources.mcps.join('、') || '无'}`];
    if (recommendedAgent !== undefined) {
      const previousRecommendation = typeof (config.agents as PlainObject | undefined)?.recommended === 'string' ? String((config.agents as PlainObject).recommended) : '未设置';
      changes.push(`推荐 Agent：${previousRecommendation} → ${recommendedAgent || '未设置'}`);
    }
    return { path: '.spec/config.yaml', content: document.toString({ lineWidth: 120 }), baseline, flows: selectedFlows, defaultFlow: selectedDefault, ...(recommendedAgent ? { recommendedAgent } : {}), resources, flowFilesToCreate, changes };
  } finally {
    io?.close();
  }
}

/** Change team defaults, keep machine-specific overrides, then reconcile this machine. */
export async function commandChangeGlobal(root: string, parsed: ParsedArgs): Promise<void> {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY && !hasFlag(parsed.flags, 'no-prompt'));
  if (!interactive && flagValue(parsed.flags, 'flows') === undefined && flagValue(parsed.flags, 'default-flow') === undefined && flagValue(parsed.flags, 'agent') === undefined) {
    throw new Error('非交互模式请指定 --flows、--default-flow 或 --agent；使用 --preview 可先查看结果');
  }
  const preview = await previewGlobalChange(root, parsed);
  if (hasFlag(parsed.flags, 'preview')) {
    output({ message: '团队配置切换预览（未写入 config.yaml、user.yaml 或缓存）', ...preview, userConfigChanged: false });
    return;
  }
  if (process.stdin.isTTY && process.stdout.isTTY && !hasFlag(parsed.flags, 'no-prompt')) {
    const io = createTuiIO(root, { stepIndex: 1, stepTotal: 1, title: '确认团队配置' });
    try {
      io.log(`拟更新 .spec/config.yaml：\n${preview.changes.map(change => `- ${change}`).join('\n')}\n新增流程副本：${preview.flowFilesToCreate.map(item => item.target).join('、') || '无'}\n\n现有 .spec/user.yaml 中明确设置的 Agent 和流程将保留。`);
      if (!await io.confirm('确认应用团队配置并刷新本机资源与缓存？')) { io.log('已取消团队配置切换，未写入。'); return; }
    } catch (error) {
      if (error instanceof WizardCancel) { io.log('已取消团队配置切换，未写入。'); return; }
      throw error;
    } finally { io.close(); }
  }
  const configFile = await projectPath(root, '.spec/config.yaml');
  const current = await readFile(configFile, 'utf8');
  if (current !== preview.baseline) throw new Error('.spec/config.yaml 在预览之后已变化，为避免覆盖团队修改，请重新执行 change global');
  for (const item of preview.flowFilesToCreate) {
    const target = await projectPath(root, item.target);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(item.source, target, constants.COPYFILE_EXCL); // 并发创建时保留先到的项目模板。
  }
  const beforeWrite = await readFile(configFile, 'utf8');
  if (beforeWrite !== preview.baseline) throw new Error('.spec/config.yaml 在流程模板准备期间已变化；未覆盖配置，请检查新增的流程副本后重试');
  await writeFile(configFile, preview.content, 'utf8');
  const setupFlags: Record<string, string | boolean> = { 'no-prompt': true };
  await commandSetup(root, { positional: [], flags: setupFlags });
  output({ message: '团队默认配置已更新，并已按本机配置刷新资源与缓存', path: preview.path, changes: preview.changes, flowFilesCreated: preview.flowFilesToCreate.map(item => item.target), userPreferencesPreserved: true, flows: preview.flows, defaultFlow: preview.defaultFlow, recommendedAgent: preview.recommendedAgent ?? null });
}
