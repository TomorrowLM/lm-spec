import { readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { filterFlow, resourceSet } from './cache.js';

export * from './cache.js';

export type PlainObject = Record<string, any>;
export type FeatureMode = 'page' | 'module';
export interface ProjectConfig extends PlainObject {
  flows: { enabled: string[]; default: string };
  features?: { mode: FeatureMode; [key: string]: any };
  output: { root: string; features: { dir: string; [key: string]: any }; design: { dir: string; [key: string]: any }; [key: string]: any };
}
export interface UserConfig extends PlainObject { features?: { mode: FeatureMode }; resources?: PlainObject; flowResources?: PlainObject }
export interface FlowDefinition extends PlainObject { name: string; nodes: PlainObject[] }

/** 是否为纯对象（非数组、非 null）。 */
function isPlain(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 分层合并：override 的同名键覆盖 base。
 * 对象递归合并，数组与标量整体替换；override 里显式的 null 表示删除该键。
 */
export function deepMerge(base: PlainObject, override: PlainObject): PlainObject {
  const result: PlainObject = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === null) { delete result[key]; continue; }
    if (isPlain(value) && isPlain(result[key])) result[key] = deepMerge(result[key], value);
    else result[key] = value;
  }
  return result;
}

export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function object(value: unknown, label: string): PlainObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是对象`);
  return value as PlainObject;
}
export function validName(name: unknown, label: string): asserts name is string {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || name === '..') throw new Error(`${label}无效`);
}
export async function projectPath(root: string, relative: string): Promise<string> {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw new Error('路径必须是项目内的相对路径');
  const base = await realpath(root);
  const target = path.resolve(base, relative);
  const lexical = path.relative(base, target);
  if (lexical === '..' || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) throw new Error('路径超出项目工作区');
  let ancestor = target;
  while (true) {
    try {
      const physical = await realpath(ancestor);
      const difference = path.relative(base, physical);
      if (difference === '..' || difference.startsWith(`..${path.sep}`) || path.isAbsolute(difference)) throw new Error('路径通过链接超出项目工作区');
      break;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
      const next = path.dirname(ancestor);
      if (next === ancestor) throw error;
      ancestor = next;
    }
  }
  return target;
}

export async function readYaml(file: string): Promise<PlainObject> {
  try { return object(parse(await readFile(file, 'utf8'), { uniqueKeys: true }), file); }
  catch (error: any) { throw new Error(`无法读取或解析 ${file}: ${error.message}`, { cause: error }); }
}

/** 读取 YAML，文件不存在返回空对象；解析失败仍报错。用于可缺失的个人覆盖层。 */
async function readYamlOptional(file: string): Promise<PlainObject> {
  try { return await readYaml(file); }
  catch (error: any) {
    const code = error?.code ?? error?.cause?.code;
    if (code === 'ENOENT') return {};
    throw error;
  }
}
export function resolveVariables<T>(value: T, projectVars: PlainObject = {}, flowVars: PlainObject = {}, configTree?: PlainObject): T {
  const resolve = (item: any): any => {
    if (typeof item === 'string') return item.replace(/\{(project|flow|output|features|resources|agents|templates)((?:\.[a-zA-Z_][\w-]*)+)\}/g, (match, scope: string, rest: string) => {
      const keys = rest.slice(1).split('.');
      // {output.*}/{features.*} 等直接按合并配置树取值——整个 YAML 就是变量空间，无需预注册。
      if (scope !== 'project' && scope !== 'flow') {
        if (!configTree) return match;
        let cursor: any = configTree;
        for (const key of [scope, ...keys]) {
          if (!isPlain(cursor) || !(key in cursor)) throw new Error(`配置路径不存在: ${scope}${rest}`);
          cursor = cursor[key];
        }
        if (typeof cursor !== 'string' && typeof cursor !== 'number') throw new Error(`配置值不是标量: ${scope}${rest}`);
        return String(cursor);
      }
      if (keys.length !== 1) throw new Error(`变量只支持一层: ${scope}${rest}`);
      const variables = scope === 'project' ? projectVars : flowVars;
      const found = variables[keys[0]];
      if (typeof found !== 'string') throw new Error(`变量未定义或不是字符串: ${scope}.${keys[0]}`);
      if (/\{(?:project|flow)\./.test(found)) throw new Error(`暂不支持嵌套变量: ${scope}.${keys[0]}`);
      return found;
    });
    if (Array.isArray(item)) return item.map(resolve);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, nested]) => [key, resolve(nested)]));
    return item;
  };
  return resolve(value) as T;
}

export async function loadFlow(root: string, name: string, projectVars: PlainObject = {}, configTree?: PlainObject): Promise<FlowDefinition> {
  validName(name, '流程名称');
  const override = await projectPath(root, `.spec/flows/${name}.yaml`);
  let raw: PlainObject;
  try { await readFile(override); raw = await readYaml(override); }
  catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
     raw = await readYaml(path.join(packageRoot, 'assets', 'flows', `${name}.yaml`));
  }
  if (raw.name !== name || !Array.isArray(raw.nodes)) throw new Error(`流程 ${name} 的名称或节点列表无效`);
  // 整个合并配置 YAML 就是变量空间：{output.features.dir} 等路径直接取值；
  // {project.*} 读项目 variables，{flow.*} 读本流程 variables（先按配置树解析）。
  const flowVars = resolveVariables(object(raw.variables ?? {}, '流程变量'), projectVars, {}, configTree);
  const flow = resolveVariables(raw, projectVars, flowVars, configTree) as FlowDefinition;
  // variables 块替换为解析后的值，缓存与下游读到的都是实际路径。
  (flow as PlainObject).variables = flowVars;
  const nodes = new Map<string, PlainObject>();
  for (const candidate of flow.nodes) {
    const node = object(candidate, '流程节点'); validName(node.id, '节点 ID');
    if (nodes.has(node.id)) throw new Error(`流程 ${name} 存在重复节点: ${node.id}`);
    if (!['agent', 'approval', 'check', 'doc'].includes(node.type)) throw new Error(`节点 ${node.id} 类型无效`);
    if (node.dependsOn !== undefined && (!Array.isArray(node.dependsOn) || node.dependsOn.some((id: any) => typeof id !== 'string'))) throw new Error(`节点 ${node.id} 依赖格式无效`);
    nodes.set(node.id, node);
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error(`流程 ${name} 依赖存在环: ${id}`);
    if (visited.has(id)) return;
    const node = nodes.get(id); if (!node) throw new Error(`流程 ${name} 引用了未知节点: ${id}`);
    visiting.add(id); for (const dep of node.dependsOn ?? []) visit(dep); visiting.delete(id); visited.add(id);
  }
  for (const id of nodes.keys()) visit(id);
  return flow;
}

/** 列出可选流程模板：包内 assets/flows 与项目 .spec/flows 的并集，标题取 YAML 的 title。 */
export async function listFlowTemplates(root: string): Promise<{ name: string; title: string; source: 'builtin' | 'project' }[]> {
  const found = new Map<string, { name: string; title: string; source: 'builtin' | 'project' }>();
  for (const [dir, source] of [[path.join(packageRoot, 'assets', 'flows'), 'builtin'], [path.join(root, '.spec', 'flows'), 'project']] as const) {
    let entries: string[];
    try { entries = (await readdir(dir)).filter(item => item.endsWith('.yaml')); }
    catch (error: any) { if (error?.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      const name = entry.slice(0, -5);
      try { validName(name, '流程名称'); } catch { continue; }
      try {
        const raw = await readYaml(path.join(dir, entry));
        if (raw.name !== name || !Array.isArray(raw.nodes)) continue;
        found.set(name, { name, title: typeof raw.title === 'string' && raw.title ? raw.title : name, source });
      } catch { /* 非法 YAML 不进入候选，加载时再报具体错误 */ }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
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
  const raw = await readYaml(configFile);
  // 个人覆盖层可缺失（如刚生成 config 尚未写 user）；缺失时生效值即公共层。
  const user = await readYamlOptional(userFile);
  const legacy = raw.version !== 2 || (user.initialization !== undefined && user.version === undefined);
  let config: PlainObject;
  if (legacy) {
    const initialization = isPlain(user.initialization) ? user.initialization : {};
    config = {
      ...raw,
      features: isPlain(user.features) ? user.features : undefined,
      resources: {
        skills: Array.isArray(initialization.skills) ? initialization.skills : [],
        mcps: Array.isArray(initialization.mcps) ? initialization.mcps : [],
      },
      flowResources: user.flowResources ?? {},
    };
  } else {
    config = deepMerge(raw, user);
  }
  return { config: config as ProjectConfig, user: user as UserConfig, legacy };
}

export async function loadProject(root: string): Promise<{ config: ProjectConfig; user: UserConfig; flows: Record<string, FlowDefinition>; legacy: boolean }> {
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
  design.specDir ??= 'spec';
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
    return { ...node, prerequisites: next, resourceInstructions: instructions };
  }) };
}
