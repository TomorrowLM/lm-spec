import { readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { filterFlow, resourceSet } from './flow-resources.js';
import type { FeatureMode, FlowDefinition, PlainObject, ProjectConfig, UserConfig } from './types.js';
export type { FeatureMode, FlowDefinition, PlainObject, ProjectConfig, UserConfig } from './types.js';
export { filterFlow, orderFlowNodeFields, resourceSet } from './flow-resources.js';

import { deepMerge, isPlain } from './merge.js';
import { resourceInputs } from './resource-inputs.js';
export { deepMerge } from './merge.js';
import { LEGACY_PROJECT_SETTINGS_PATH, PROJECT_SETTINGS_PATH, mergeProjectSettings } from './project-settings.js';

import { object, validName, projectPath, readYaml, packageRoot } from './common.js';
export { validName, projectPath, readYaml, packageRoot } from './common.js';
import { resolveVariables, loadFlow, listFlowTemplates } from './flow.js';
export { resolveVariables, loadFlow, listFlowTemplates } from './flow.js';

/** 读取 YAML，文件不存在返回空对象；解析失败仍报错。用于可缺失的个人覆盖层。 */
async function readYamlOptional(file: string): Promise<PlainObject> {
  try { return await readYaml(file); }
  catch (error: any) {
    const code = error?.code ?? error?.cause?.code;
    if (code === 'ENOENT') return {};
    throw error;
  }
}
/**
 * 读取并分层合并两个配置文件，返回生效视图。
 * - 新格式（config.version === 2）：user.yaml 是个人覆盖层，deepMerge 覆盖 config 同名键；
 *   features / resources / flowResources 都来自合并结果。
 * - 旧格式（无 version 或含 initialization）：config.yaml 为唯一配置源，
 *   features.mode 取 user.features，resources 取 user.initialization，flowResources 取 user。
 * legacy 标记供 doctor 提示迁移。
 */
export async function readLayered(root: string): Promise<{ config: ProjectConfig; user: UserConfig; legacy: boolean }> {
  const configFile = await projectPath(root, '.spec/config.yaml');
  const userFile = await projectPath(root, '.spec/user.yaml');
  const projectSettingsFile = await projectPath(root, PROJECT_SETTINGS_PATH);
  const legacyProjectSettingsFile = await projectPath(root, LEGACY_PROJECT_SETTINGS_PATH);
  const team = await readYaml(configFile);
  const projectSettings = await readYamlOptional(projectSettingsFile);
  const legacyProjectSettings = Object.keys(projectSettings).length ? {} : await readYamlOptional(legacyProjectSettingsFile);
  // 个人覆盖层可缺失（如刚生成 config 尚未写 user）；缺失时生效值即公共层。
  const user = await readYamlOptional(userFile);
  const legacy = team.version !== 2 || (user.initialization !== undefined && user.version === undefined);
  // config.yaml 声明团队流程与资源要求；project.yaml 保存项目输出设置。没有新文件时才读旧 variables.yaml。
  const base = mergeProjectSettings(team, legacyProjectSettings, projectSettings);
  let config: PlainObject;
  if (legacy) {
    const initialization = isPlain(user.initialization) ? user.initialization : {};
    config = {
      ...base,
      features: isPlain(user.features) ? user.features : undefined,
      resources: {
        skills: Array.isArray(initialization.skills) ? initialization.skills : [],
        mcps: Array.isArray(initialization.mcps) ? initialization.mcps : [],
      },
      flowResources: user.flowResources ?? {},
    };
  } else {
    config = deepMerge(base, user);
  }
  return { config: config as ProjectConfig, user: user as UserConfig, legacy };
}

/** 读取并校验项目配置，但不解析流程文件；供升级等需要修复流程副本的操作使用。 */
export async function loadProjectConfig(root: string): Promise<{ config: ProjectConfig; user: UserConfig; legacy: boolean }> {
  const { config: raw, user, legacy } = await readLayered(root);
  const flows = object(raw.flows, 'flows');
  if (!Array.isArray(flows.enabled) || flows.enabled.some((name: any) => typeof name !== 'string') || new Set(flows.enabled).size !== flows.enabled.length || typeof flows.default !== 'string' || !flows.enabled.includes(flows.default)) throw new Error('启用流程或默认流程无效');
  if (raw.features?.mode !== 'page' && raw.features?.mode !== 'module') throw new Error('缺少有效的 features.mode（config.yaml 或 user.yaml），请重新初始化或确认文档组织方式');
  const output = object(raw.output ?? {}, 'output');
  const features = object(output.features ?? {}, 'output.features');
  // 兼容旧键：output.changes 已更名 output.design，读到旧配置时就地迁移。
  if (output.design === undefined && isPlain(output.changes)) { output.design = output.changes; delete output.changes; }
  const design = object(output.design ?? {}, 'output.design');
  output.root ??= 'docs'; features.dir ??= 'features'; design.dir ??= 'design';
  features.overview ??= 'README.md';
  features.page ??= '{pagePath}/index.md';
  features.module ??= '{module}/README.md';
  features.feature ??= '{module}/{feature}.md';
  features.document ??= raw.features.mode === 'page' ? features.page : features.module;
  design.folder ??= '{date}-{slug}-design';
  design.entry ??= 'index.md';
  design.tasksDir ??= 'tasks';
  design.ledger ??= 'tasks.json';
  design.results ??= 'results/{taskId}.md';
  design.reworks ??= 'reworks/{taskId}/iteration-{attempt}.md';
  design.evidence ??= 'evidence/{nodeId}.md';
  // 页面注册表默认值：旧配置没有 registry 键时补齐，流程占位符 {output.features.registry.file} 才可解析。
  if (!isPlain(features.registry)) features.registry = {};
  if (typeof features.registry.file !== 'string' || !features.registry.file) features.registry.file = 'pages.yaml';
  if (!isPlain(features.registry.entry)) features.registry.entry = {
    title: '{pageTitle}', path: '{routePath}', description: '{description}',
    design: [{ title: '{designTitle}', path: '{designDir}' }],
  };
  await projectPath(root, path.join(output.root, features.dir));
  await projectPath(root, path.join(output.root, design.dir));
  output.features = features; output.design = design; raw.output = output as ProjectConfig['output'];
  return { config: raw as ProjectConfig, user, legacy };
}

export async function loadProject(root: string): Promise<{ config: ProjectConfig; user: UserConfig; flows: Record<string, FlowDefinition>; legacy: boolean }> {
  const { config: raw, user, legacy } = await loadProjectConfig(root);
  const flows = object(raw.flows, 'flows');
  const definitions: Record<string, FlowDefinition> = {};
  // 整个合并配置树作为变量空间传入：流程里 {output.features.dir} 等直接取值，随用户配置动态解析。
  const projectVars = object(raw.variables ?? {}, '项目变量');
  for (const name of flows.enabled) definitions[name] = filterFlow(applyNodeResources(await loadFlow(root, name, projectVars, raw), name, raw), resourceSet(raw, 'skills'), resourceSet(raw, 'mcps'));
  return { config: raw as ProjectConfig, user, flows: definitions, legacy };
}

/** 将合并后的节点资源用于实际执行，资源专属指令与声明一起替换。 */
export function applyNodeResources(flow: FlowDefinition, name: string, config: PlainObject): FlowDefinition {
  const nodes = config.flowResources?.[name]?.nodes;
  if (!isPlain(nodes)) return flow;
  return { ...flow, nodes: flow.nodes.map(node => {
    const selected = nodes[node.id];
    if (!isPlain(selected)) return node;
    const original = isPlain(node.prerequisites) ? node.prerequisites : {};
    const next: PlainObject = { ...original };
    const instructions: PlainObject[] = Array.isArray(selected.resourceInstructions)
      ? selected.resourceInstructions.filter((item: any) => isPlain(item) && typeof item.resource === 'string' && typeof item.instructions === 'string')
      : Array.isArray(node.resourceInstructions) ? [...node.resourceInstructions] : [];
    if (Array.isArray(selected.skills)) {
      next.skills = selected.skills.map((item: any) => {
        if (typeof item === 'string') return item;
        if (!isPlain(item) || typeof item.name !== 'string') throw new Error(`流程 ${name} 节点 ${node.id} 技能声明无效`);
        if (typeof item.instructions === 'string') {
          const index = instructions.findIndex(entry => entry.resource === item.name);
          if (index >= 0) instructions.splice(index, 1);
          instructions.push({ resource: item.name, instructions: item.instructions });
        }
        return item.name;
      });
    }
    if (Array.isArray(selected.mcp)) {
      const originals = Array.isArray(original.mcp) ? original.mcp : [];
      next.mcp = selected.mcp.map((item: any) => {
        const server = typeof item === 'string' ? item : isPlain(item) ? item.server : undefined;
        if (typeof server !== 'string' || !server) throw new Error(`流程 ${name} 节点 ${node.id} MCP 声明无效`);
        const previous = originals.find((entry: any) => isPlain(entry) && entry.server === server);
        if (typeof item === 'string') return previous ?? item;
        const { instructions: instruction, ...entry } = item;
        if (typeof instruction === 'string') {
          const index = instructions.findIndex(entry => entry.resource === server);
          if (index >= 0) instructions.splice(index, 1);
          instructions.push({ resource: server, instructions: instruction });
        }
        return { ...(isPlain(previous) ? previous : {}), ...entry };
      });
    }
    const selection = isPlain(node.resourceSelection) ? node.resourceSelection : undefined;
    let resourceSelection = node.resourceSelection;
    if (selection) {
      const activeSkills = new Set(selection.mode === 'none' ? [] : Array.isArray(next.skills) ? next.skills as string[] : []);
      const activeMcpEntries = selection.mode === 'none' ? [] : Array.isArray(next.mcp) ? next.mcp as any[] : [];
      const activeMcps = new Set(activeMcpEntries.map(item => typeof item === 'string' ? item : item.server));
      const activeTools = new Set(selection.mode === 'none' ? [] : Array.isArray(next.tools) ? next.tools as string[] : []);
      const instructionMap = new Map(instructions.map(item => [item.resource, item.instructions]));
      const skills = (Array.isArray(selection.skills) ? selection.skills : []).filter((item: any) => activeSkills.has(typeof item === 'string' ? item : item.name)).map((item: any) => {
        const name = typeof item === 'string' ? item : item.name;
        const instruction = instructionMap.get(name);
        return typeof item === 'string' ? { name, ...(instruction ? { instructions: instruction } : {}) } : { ...item, ...(instruction ? { instructions: instruction } : {}) };
      });
      const presentSkills = new Set(skills.map((item: any) => item.name));
      for (const name of activeSkills) if (!presentSkills.has(name)) skills.push({ name, ...(instructionMap.has(name) ? { instructions: instructionMap.get(name) } : {}) });
      const mcp = (Array.isArray(selection.mcp) ? selection.mcp : []).filter((item: any) => activeMcps.has(typeof item === 'string' ? item : item.server)).map((item: any) => {
        const server = typeof item === 'string' ? item : item.server;
        const current = activeMcpEntries.find((entry: any) => (typeof entry === 'string' ? entry : entry.server) === server);
        const instruction = instructionMap.get(server);
        return { ...(typeof item === 'string' ? { server } : item), ...(typeof current === 'object' && current ? current : {}), ...(instruction ? { instructions: instruction } : {}) };
      });
      const presentMcps = new Set(mcp.map((item: any) => item.server));
      for (const entry of activeMcpEntries) {
        const server = typeof entry === 'string' ? entry : entry.server;
        if (!presentMcps.has(server)) mcp.push({ ...(typeof entry === 'string' ? { server } : entry), ...(instructionMap.has(server) ? { instructions: instructionMap.get(server) } : {}) });
      }
      const tools = [...activeTools];
      const validOrder = new Set([...skills.map((item: any) => `skill:${item.name}`), ...mcp.map((item: any) => `mcp:${item.server}`), ...tools.map(name => `tool:${name}`)]);
      const order = (Array.isArray(selection.order) ? selection.order.filter((id: string) => validOrder.has(id)) : []) as string[];
      for (const id of [...skills.map((item: any) => `skill:${item.name}`), ...mcp.map((item: any) => `mcp:${item.server}`), ...tools.map(name => `tool:${name}`)]) if (!order.includes(id)) order.push(id);
      resourceSelection = { ...selection, skills, mcp, tools, order };
    }
    return { ...node, prerequisites: next, resourceInstructions: instructions, resourceSelection, ...(selection ? { userInputs: resourceInputs(resourceSelection as PlainObject) } : {}) };
  }) };
}
