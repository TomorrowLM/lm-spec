import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isMap, isSeq, parseDocument } from 'yaml';
import { packageRoot, projectPath, readYaml, validName, type PlainObject } from '../config/index.js';
import { applySync, collectFlowResources, previewSync } from './index.js';

type Snapshot = Record<string, Record<string, unknown>>;
type Baseline = { version: 1; config: Snapshot; template: Snapshot };
const statePath = '.spec/sync-baseline.json';
const sorted = (value: unknown): string => JSON.stringify(value, (_key, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a.localeCompare(b))) : item);
const same = (a: unknown, b: unknown): boolean => sorted(a) === sorted(b);
const record = (value: unknown): PlainObject => value && typeof value === 'object' && !Array.isArray(value) ? value as PlainObject : {};
function comparableNode(value: unknown): unknown {
  if (value === undefined) return undefined;
  const node = record(value);
  const instructions = new Map<string, string>();
  if (Array.isArray(node.resourceInstructions)) for (const item of node.resourceInstructions) {
    if (item && typeof item.resource === 'string' && typeof item.instructions === 'string') instructions.set(item.resource, item.instructions);
  }
  const skills = Array.isArray(node.skills) ? node.skills.map((item: any) => {
    if (typeof item === 'string') return item;
    if (item && typeof item.instructions === 'string') instructions.set(item.name, item.instructions);
    return item?.name;
  }) : [];
  const mcp = Array.isArray(node.mcp) ? node.mcp.map((item: any) => {
    if (typeof item === 'string') return item;
    const { instructions: instruction, ...rest } = record(item);
    if (typeof instruction === 'string') instructions.set(rest.server, instruction);
    return rest;
  }) : [];
  return { skills, mcp, resourceInstructions: [...instructions].sort(([a], [b]) => a.localeCompare(b)) };
}
const sameNode = (a: unknown, b: unknown): boolean => same(comparableNode(a), comparableNode(b));

/** 初始化时仅为已一致的团队节点建立基线，不修改已有基线或项目配置。 */
export async function establishInitialBaseline(root: string): Promise<boolean> {
  const stateFile = await projectPath(root, statePath);
  try { await readFile(stateFile, 'utf8'); return false; }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const config = await readYaml(await projectPath(root, '.spec/config.yaml'));
  if (!Array.isArray(config.flows?.enabled)) return false;
  const flows: string[] = config.flows.enabled;
  const scanned = await collectFlowResources(root, flows, record(config.variables));
  const state: Baseline = { version: 1, config: {}, template: {} };
  for (const flow of flows) {
    const team = record(record(record(config.flowResources)[flow]).nodes);
    const template = scanned.flowResources[flow].nodes;
    const ids = new Set([...Object.keys(team), ...Object.keys(template)]);
    if ([...ids].some(id => !sameNode(team[id], template[id]))) return false;
    state.config[flow] = team;
    state.template[flow] = template;
  }
  try { await writeFile(stateFile, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false; throw error; }
  return true;
}

/** 同步团队层的流程资源；历史基线必须与项目一起共享。 */
export async function syncBidirectional(root: string, direction: 'config' | 'template', options: { flow?: string; preview?: boolean } = {}): Promise<PlainObject> {
  const configPath = await projectPath(root, '.spec/config.yaml');
  const stateFile = await projectPath(root, statePath);
  const configRaw = await readFile(configPath, 'utf8');
  const config = await readYaml(configPath);
  const enabled: string[] = config.flows?.enabled;
  if (!Array.isArray(enabled) || enabled.some(name => typeof name !== 'string')) throw new Error('团队 config.yaml 的 flows.enabled 无效');
  if (options.flow) validName(options.flow, '流程名称');
  const flows = options.flow ? [options.flow] : enabled;
  if (flows.some(name => !enabled.includes(name))) throw new Error('指定流程未在团队配置中启用');
  let state: Baseline = { version: 1, config: {}, template: {} };
  let stateRaw: string | null = null;
  try {
    stateRaw = await readFile(stateFile, 'utf8');
    const parsed = JSON.parse(stateRaw);
    if (parsed?.version !== 1 || !parsed.config || !parsed.template) throw new Error('格式无效');
    state = parsed;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`无法读取同步基线：${(error as Error).message}`);
  }
  const scanned = await collectFlowResources(root, flows, record(config.variables));
  const assertStateUnchanged = async (): Promise<void> => {
    let current: string | null = null;
    try { current = await readFile(stateFile, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (current !== stateRaw) throw new Error('同步基线已变化，请重新同步');
  };
  const team: Snapshot = {};
  const templates: Snapshot = {};
  for (const flow of flows) {
    team[flow] = record(record(record(config.flowResources)[flow]).nodes);
    templates[flow] = scanned.flowResources[flow].nodes;
    const ids = new Set([...Object.keys(team[flow]), ...Object.keys(templates[flow])]);
    for (const id of ids) {
      const left = team[flow][id], right = templates[flow][id];
      const templateNode = record(right);
      if (direction === 'config' && left === undefined && (Array.isArray(templateNode.skills) && templateNode.skills.length || Array.isArray(templateNode.mcp) && templateNode.mcp.length)) {
        throw new Error(`同步冲突：流程 ${flow} 节点 ${id} 有模板资源但团队配置中缺少该节点，请先核对配置`);
      }
      const oldLeft = state.config[flow]?.[id], oldRight = state.template[flow]?.[id];
      const hasBaseline = oldLeft !== undefined && oldRight !== undefined;
      if (!hasBaseline) {
        if (left !== undefined && right !== undefined && !sameNode(left, right)) throw new Error(`同步冲突：流程 ${flow} 节点 ${id} 缺少基线且两边不一致，请先人工核对`);
        continue;
      }
      const leftChanged = !same(left, oldLeft), rightChanged = !same(right, oldRight);
      if (!sameNode(left, right) && ((leftChanged && rightChanged) || (direction === 'config' ? rightChanged : leftChanged))) {
        throw new Error(`同步冲突：流程 ${flow} 节点 ${id} 的配置和模板存在未同步的修改，请先人工核对`);
      }
    }
  }
  if (direction === 'template') {
    const preview = await previewSync(root, options.flow, { teamOnly: true });
    if (options.preview) return { direction, changes: preview.changes, warnings: preview.warnings };
    await assertStateUnchanged();
    await applySync(root, preview);
  } else {
    const files: { file: string; before: string | null; content: string }[] = [];
    const configDocument = parseDocument(configRaw, { uniqueKeys: true });
    if (configDocument.errors.length) throw new Error(`团队配置无法解析：${configDocument.errors[0].message}`);
    let configNormalized = false;
    for (const flow of flows) {
      const file = await projectPath(root, `.spec/flows/${flow}.yaml`);
      let before: string | null = null;
      try { before = await readFile(file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      const source = before ?? await readFile(path.join(packageRoot, 'assets', 'flows', `${flow}.yaml`), 'utf8');
      const document = parseDocument(source, { uniqueKeys: true });
      if (document.errors.length) throw new Error(`流程 ${flow} 无法解析：${document.errors[0].message}`);
      const nodes = document.get('nodes');
      if (!isSeq(nodes)) throw new Error(`流程 ${flow} 的节点无效`);
      const found = new Set<string>();
      for (const node of nodes.items) {
        if (!isMap(node)) continue;
        const id = String(node.get('id') ?? '');
        const selected = team[flow][id];
        if (selected === undefined) continue;
        const data = record(selected);
        if (!Array.isArray(data.skills) || !Array.isArray(data.mcp)) throw new Error(`流程 ${flow} 节点 ${id} 资源列表无效`);
        found.add(id);
        const existing = node.get('prerequisites');
        if (existing !== undefined && existing !== null && !isMap(existing)) throw new Error(`流程 ${flow} 节点 ${id} prerequisites 无效`);
        const prerequisites = isMap(existing) ? existing : document.createNode({});
        if (!isMap(prerequisites)) throw new Error(`流程 ${flow} 节点 ${id} prerequisites 无效`);
        const instructions = Array.isArray(data.resourceInstructions) ? [...data.resourceInstructions] : [];
        const skillNames = data.skills.map((item: any) => {
          if (typeof item === 'string') return item;
          if (!item || typeof item.name !== 'string') throw new Error(`流程 ${flow} 节点 ${id} 技能无效`);
          if (typeof item.instructions === 'string') instructions.push({ resource: item.name, instructions: item.instructions });
          return item.name;
        });
        const servers = data.mcp.map((item: any) => {
          if (typeof item === 'string') return item;
          if (!item || typeof item.server !== 'string') throw new Error(`流程 ${flow} 节点 ${id} MCP 无效`);
          const { instructions: instruction, ...rest } = item;
          if (typeof instruction === 'string') instructions.push({ resource: item.server, instructions: instruction });
          return rest;
        });
        const allowed = new Set([...skillNames, ...servers.map((item: any) => typeof item === 'string' ? item : item.server)]);
        const applicable = new Map<string, string>();
        for (const item of instructions) if (item && typeof item.resource === 'string' && typeof item.instructions === 'string' && allowed.has(item.resource)) applicable.set(item.resource, item.instructions);
        const finalInstructions = [...applicable].map(([resource, instruction]) => ({ resource, instructions: instruction }));
        if (Array.isArray(data.resourceInstructions)) {
          const retained = data.resourceInstructions.filter((item: any) => item && typeof item.resource === 'string' && allowed.has(item.resource));
          if (!same(retained, data.resourceInstructions)) {
            configDocument.setIn(['flowResources', flow, 'nodes', id, 'resourceInstructions'], retained);
            configNormalized = true;
          }
        }
        const selection = node.get('resourceSelection');
        if (document.get('version') === 2) {
          const resources = (node.get('resources') as any)?.toJSON?.() ?? { mode:'all', items:[] };
          const chosen = new Map<string,any>();
          for (const name of skillNames) chosen.set('skill:'+name, {type:'skill',name});
          for (const item of servers) {
            const {server,...other} = typeof item === 'string' ? {server:item} : item;
            chosen.set('mcp:'+server, {type:'mcp',name:server,...other});
          }
          const items:any[] = [];
          for (const item of resources.items) {
            const id = item.type+':'+item.name;
            if (item.type === 'tool' || chosen.has(id)) items.push({...item,...chosen.get(id)});
            chosen.delete(id);
          }
          items.push(...chosen.values());
          for (const item of items) if (applicable.has(item.name)) item.instructions = applicable.get(item.name);
          if (items.length || node.has('resources')) node.set('resources',document.createNode({...resources,items}));
        } else if (isMap(selection)) {
          const instructionByName = new Map(finalInstructions.map(item => [item.resource, item.instructions]));
          const selectedSkills = skillNames.map(name => ({ name, ...(instructionByName.has(name) ? { instructions: instructionByName.get(name) } : {}) }));
          const selectedMcps = servers.map((entry: any) => {
            const server = typeof entry === 'string' ? entry : entry.server;
            return { ...(typeof entry === 'string' ? { server } : entry), ...(instructionByName.has(server) ? { instructions: instructionByName.get(server) } : {}) };
          });
          const existingTools = (selection.get('tools') as any)?.toJSON?.() ?? [];
          const toolNames = Array.isArray(existingTools) ? existingTools : [];
          const validOrder = new Set([...skillNames.map(name => `skill:${name}`), ...selectedMcps.map((item: any) => `mcp:${item.server}`), ...toolNames.map((name: string) => `tool:${name}`)]);
          const existingOrder = (selection.get('order') as any)?.toJSON?.() ?? [];
          const order = (Array.isArray(existingOrder) ? existingOrder.filter((id: string) => validOrder.has(id)) : []) as string[];
          for (const id of [...skillNames.map(name => `skill:${name}`), ...selectedMcps.map((item: any) => `mcp:${item.server}`), ...toolNames.map((name: string) => `tool:${name}`)]) if (!order.includes(id)) order.push(id);
          selection.set('skills', document.createNode(selectedSkills));
          selection.set('mcp', document.createNode(selectedMcps));
          selection.set('tools', document.createNode(toolNames));
          selection.set('order', document.createNode(order));
          node.delete('prerequisites');
          node.delete('resourceInstructions');
        } else {
          prerequisites.set('skills', document.createNode(skillNames));
          prerequisites.set('mcp', document.createNode(servers));
          node.set('prerequisites', prerequisites);
          if (finalInstructions.length) node.set('resourceInstructions', document.createNode(finalInstructions));
          else node.delete('resourceInstructions');
        }
      }
      for (const id of Object.keys(team[flow])) if (!found.has(id)) throw new Error(`流程 ${flow} 中不存在配置节点 ${id}`);
      files.push({ file, before, content: document.toString({ lineWidth: 120 }) });
    }
    if (options.preview) return { direction, files: files.map(item => path.relative(root, item.file)) };
    if (await readFile(configPath, 'utf8') !== configRaw) throw new Error('配置在同步过程中发生变化，请重试');
    await assertStateUnchanged();
    for (const item of files) {
      let current: string | null = null;
      try { current = await readFile(item.file, 'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      if (current !== item.before) throw new Error('模板在同步过程中发生变化，请重试');
    }
    for (const item of files) {
      await mkdir(path.dirname(item.file), { recursive: true });
      await writeFile(item.file, item.content, { encoding: 'utf8', ...(item.before === null ? { flag: 'wx' } : {}) });
    }
    if (configNormalized) await writeFile(configPath, configDocument.toString({ lineWidth: 120 }), 'utf8');
  }
  const updatedConfig = await readYaml(configPath);
  const updatedScan = await collectFlowResources(root, flows, record(updatedConfig.variables));
  for (const flow of flows) {
    state.config[flow] = record(record(record(updatedConfig.flowResources)[flow]).nodes);
    state.template[flow] = updatedScan.flowResources[flow].nodes;
  }
  await writeFile(stateFile, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', ...(stateRaw === null ? { flag: 'wx' } : {}) });
  return { direction, flows, baseline: statePath };
}
