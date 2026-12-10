import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parse, parseDocument } from 'yaml';
import { loadFlow, packageRoot, projectPath, readLayered, readYaml, resolveVariables, validName, type PlainObject } from '../config/index.js';

export interface FlowNodeResources {
  skills: string[];
  mcp: (string | PlainObject)[];
  resourceInstructions?: { resource: string; instructions: string }[];
}

/** 单个流程的资源声明；nodes 之外的键是项目手写内容，同步时原样保留。 */
export interface FlowResourceEntry extends PlainObject {
  nodes: Record<string, FlowNodeResources>;
}

export interface SyncSource {
  flow: string;
  /** 面向终端用户的流程文件位置：项目覆盖写相对路径，内置模板写 lm-spec 包内路径。 */
  path: string;
  hash: string;
}

export interface SyncPreview {
  /** 本次同步范围内的流程名。 */
  flows: string[];
  /** 同步后 flowResources 的完整目标内容（仅范围内流程，其余流程不在这里出现）。 */
  flowResources: Record<string, FlowResourceEntry>;
  /** 应用后要写入的 config.yaml 全文。 */
  content: string;
  /** 预览时 config.yaml 原文，用于应用前的基线校验。 */
  baseline: string;
  /** 参与本次同步的流程文件及其内容校验值。 */
  sources: SyncSource[];
  changes: string[];
  warnings: string[];
  hash: string;
}

export interface SyncApplyResult {
  path: string;
  flows: string[];
  bytes: number;
}

/**
 * applySync 可接受的预览形状。CLI 可以把 previewSync 的返回值原样透传，
 * 不需要声明字段；缺少 content 或 baseline 时会被判定为过期预览并提示重新同步。
 */
export interface SyncPreviewInput {
  flows?: string[];
  flowResources?: Record<string, FlowResourceEntry>;
  content?: string;
  baseline?: string;
  sources?: SyncSource[];
  changes?: string[];
  warnings?: string[];
  hash?: string;
}

export interface FlowResourceScan {
  flowResources: Record<string, FlowResourceEntry>;
  sources: SyncSource[];
  warnings: string[];
}

function isRecord(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, label: string): PlainObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是对象`);
  return value as PlainObject;
}

function pushUnique(target: string[], value: string): void {
  if (!target.includes(value)) target.push(value);
}

function digest(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as PlainObject)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}

function previewHash(preview: Omit<SyncPreview, 'hash'>): string {
  return digest(stableStringify({ flows: preview.flows, flowResources: preview.flowResources, content: preview.content, baseline: preview.baseline, sources: preview.sources }));
}

/** 读取生效流程文件（项目同名覆盖优先于内置模板），返回相对路径与绝对路径。 */
async function flowFile(root: string, name: string): Promise<{ display: string; absolute: string }> {
  const override = await projectPath(root, `.spec/flows/${name}.yaml`);
  try {
    await readFile(override);
    return { display: `.spec/flows/${name}.yaml`, absolute: override };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    const builtin = path.join(packageRoot, 'assets', 'flows', `${name}.yaml`);
    return { display: builtin, absolute: builtin };
  }
}

function nodeResources(node: PlainObject, flowName: string, warnings: string[]): FlowNodeResources {
  const result: FlowNodeResources = { skills: [], mcp: [] };
  const declared = node.prerequisites;
  if (declared === undefined || declared === null) return result;
  if (Array.isArray(declared) || typeof declared !== 'object') {
    warnings.push(`流程 ${flowName} 节点 ${node.id} 的 prerequisites 不是对象，已忽略该节点的声明`);
    return result;
  }
  const skills = (declared as PlainObject).skills;
  if (skills !== undefined) {
    if (!Array.isArray(skills)) warnings.push(`流程 ${flowName} 节点 ${node.id} 的 prerequisites.skills 不是列表，已忽略`);
    else for (const skill of skills) {
      if (typeof skill !== 'string' || !skill) { warnings.push(`流程 ${flowName} 节点 ${node.id} 声明了无效的技能名称，已忽略`); continue; }
      pushUnique(result.skills, skill);
    }
  }
  const mcps = (declared as PlainObject).mcp;
  if (mcps !== undefined) {
    if (!Array.isArray(mcps)) warnings.push(`流程 ${flowName} 节点 ${node.id} 的 prerequisites.mcp 不是列表，已忽略`);
    else for (const item of mcps) {
      const server = typeof item === 'string' ? item : object(item, `流程 ${flowName} 节点 ${node.id} 的 mcp 声明`).server;
      if (typeof server !== 'string' || !server) { warnings.push(`流程 ${flowName} 节点 ${node.id} 的 mcp 声明缺少服务名称，已忽略`); continue; }
      if (!result.mcp.some(entry => (typeof entry === 'string' ? entry : entry.server) === server)) result.mcp.push(typeof item === 'string' ? item : { ...item });
    }
  }
  if (Array.isArray(node.resourceInstructions)) {
    const allowed = new Set([...result.skills, ...result.mcp.map(item => typeof item === 'string' ? item : item.server)]);
    result.resourceInstructions = node.resourceInstructions.filter((entry: unknown) =>
      isRecord(entry) && typeof entry.resource === 'string' && allowed.has(entry.resource) && typeof entry.instructions === 'string',
    );
  }
  return result;
}

/**
 * 按流程名提取实际生效流程文件中的技能与 MCP 服务名称。
 * init 与 sync 共用：只读流程 YAML，不写任何文件；名称记录不等于已安装或可用。
 */
export async function collectFlowResources(root: string, flows: string[], projectVars: PlainObject = {}): Promise<FlowResourceScan> {
  const flowResources: Record<string, FlowResourceEntry> = {};
  const sources: SyncSource[] = [];
  const warnings: string[] = [];
  for (const name of flows) {
    validName(name, '流程名称');
    let flow;
    try {
      flow = await loadFlow(root, name, projectVars);
    } catch (error) {
      throw new Error(`无法读取流程 ${name}：${(error as Error).message}`, { cause: error });
    }
    const nodes: Record<string, FlowNodeResources> = {};
    for (const node of flow.nodes) nodes[node.id] = nodeResources(node, name, warnings);
    flowResources[name] = { nodes };
    const file = await flowFile(root, name);
    let raw: string;
    try {
      raw = await readFile(file.absolute, 'utf8');
    } catch (error) {
      throw new Error(`无法读取流程文件 ${file.display}：${(error as Error).message}`, { cause: error });
    }
    sources.push({ flow: name, path: file.display, hash: digest(raw) });
    if (!Object.values(nodes).some((item) => item.skills.length || item.mcp.length)) warnings.push(`流程 ${name} 的节点没有声明技能或 MCP，仅登记空清单`);
  }
  return { flowResources, sources, warnings };
}

/**
 * 从尚未写盘的流程 YAML 文本重新提取资源声明。
 * init 剔除缺失资源后使用：此时项目流程副本还只存在于预览里，不能读磁盘。
 * 没有对应文本的流程沿用 fallback，保持与剔除前一致。
 */
export function collectFlowResourcesFromContent(
  flows: string[],
  files: { path: string; content: string }[],
  fallback: Record<string, FlowResourceEntry>,
  projectVars: PlainObject = {},
): Record<string, FlowResourceEntry> {
  const result: Record<string, FlowResourceEntry> = {};
  for (const name of flows) {
    const pending = files.find((file) => file.path === `.spec/flows/${name}.yaml`);
    if (!pending) { result[name] = fallback[name] ?? { nodes: {} }; continue; }
    const raw = object(parse(pending.content, { uniqueKeys: true }) ?? {}, `流程 ${name} 的剔除结果`);
    const resolved = resolveVariables(raw, projectVars, object(raw.variables ?? {}, '流程变量'));
    const nodes: Record<string, FlowNodeResources> = {};
    const discarded: string[] = [];
    if (Array.isArray(resolved.nodes)) {
      for (const candidate of resolved.nodes) {
        if (!isRecord(candidate) || typeof candidate.id !== 'string') continue;
        nodes[candidate.id] = nodeResources(candidate, name, discarded);
      }
    }
    result[name] = { nodes };
  }
  return result;
}

async function enabledFlows(root: string, teamOnly = false): Promise<{ enabled: string[]; variables: PlainObject }> {
  // 走分层生效视图：user.yaml 对 flows.enabled / variables 的覆盖同样影响同步范围。
  let raw: PlainObject;
  try {
    raw = teamOnly ? await readYaml(await projectPath(root, '.spec/config.yaml')) : (await readLayered(root)).config;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || (error as Error).message.includes('ENOENT')) throw new Error(`缺少 .spec/config.yaml，请先执行 lm-spec init 完成项目初始化`, { cause: error });
    throw error;
  }
  const flows = object(raw.flows, '生效配置的 flows');
  if (!Array.isArray(flows.enabled) || flows.enabled.some((name: unknown) => typeof name !== 'string') || !flows.enabled.length) throw new Error('flows.enabled 必须是非空的流程名称列表');
  return { enabled: [...new Set(flows.enabled as string[])], variables: object(raw.variables ?? {}, 'variables') };
}

async function configFile(root: string): Promise<string> {
  // flowResources 现在写在团队层 config.yaml；同步的基线与写回目标随之改为该文件。
  const file = await projectPath(root, '.spec/config.yaml');
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error(`缺少 ${file}，请先执行 lm-spec init 完成项目初始化`, { cause: error });
    throw error;
  }
}

function describe(entry: FlowResourceEntry | undefined, name: string): string {
  const nodes = entry?.nodes ?? {};
  const parts = Object.entries(nodes)
    .filter(([, value]) => value.skills.length || value.mcp.length)
    .map(([id, value]) => `${id}：技能 ${value.skills.join('/') || '无'}、MCP ${value.mcp.map(item => typeof item === 'string' ? item : item.server).join('/') || '无'}`);
  return `流程 ${name} 登记 ${Object.keys(nodes).length} 个节点${parts.length ? `：${parts.join('；')}` : '，未声明资源'}`;
}

/**
 * 预览「实际生效流程 YAML → .spec/config.yaml 的 flowResources」的单向同步。
 * flowResources 属团队资源索引，写在进 Git 的 config.yaml；flowName 省略时同步 flows.enabled 的全部流程，指定未启用流程时报错。
 */
export async function previewSync(root: string, flowName?: string, options: { teamOnly?: boolean } = {}): Promise<SyncPreview> {
  if (flowName !== undefined && flowName !== null) validName(flowName, '流程名称');
  const { enabled, variables } = await enabledFlows(root, options.teamOnly);
  if (flowName !== undefined && !enabled.includes(flowName)) throw new Error(`流程 ${flowName} 当前未启用，请先在 .spec/config.yaml 的 flows.enabled 中加入该流程再同步`);
  const flows = flowName !== undefined ? [flowName] : enabled;
  const baseline = await configFile(root);

  const document = parseDocument(baseline, { uniqueKeys: true });
  if (document.errors.length) throw new Error(`无法解析 .spec/config.yaml：${document.errors[0].message}`);
  const current = object(document.toJS() ?? {}, '.spec/config.yaml');
  const existing = current.flowResources === undefined || current.flowResources === null ? {} : object(current.flowResources, '.spec/config.yaml 的 flowResources');
  if (current.flowResources === null) document.setIn(['flowResources'], document.createNode({}));
  const warnings: string[] = [];
  for (const key of Object.keys(existing)) if (!enabled.includes(key)) warnings.push(`flowResources.${key} 不属于本次同步范围，保持不变`);

  const scan = await collectFlowResources(root, flows, variables);
  warnings.push(...scan.warnings);
  const changes: string[] = [];
  for (const name of flows) {
    const next = scan.flowResources[name];
    const oldNodes = isRecord(existing[name]) && isRecord(existing[name].nodes) ? existing[name].nodes : {};
    for (const [id, node] of Object.entries(next.nodes)) {
      const old = isRecord(oldNodes[id]) ? oldNodes[id] : {};
      if (node.resourceInstructions === undefined && Array.isArray(old.resourceInstructions)) {
        const available = new Set([...node.skills, ...node.mcp.map(item => typeof item === 'string' ? item : item.server)]);
        node.resourceInstructions = old.resourceInstructions.filter((entry: unknown) => isRecord(entry) && typeof entry.resource === 'string' && available.has(entry.resource));
      }
      for (const kind of ['skills', 'mcp'] as const) {
        const previous = Array.isArray(old[kind]) ? old[kind] : [];
        (node[kind] as unknown[]) = node[kind].map(value => {
          const name = typeof value === 'string' ? value : value.server;
          const oldEntry = previous.find((entry: unknown) => isRecord(entry) && (kind === 'skills' ? entry.name : entry.server) === name);
          return isRecord(oldEntry) && isRecord(value) ? { ...oldEntry, ...value } : oldEntry ?? value;
        });
      }
    }
    document.setIn(['flowResources', name], document.createNode({ ...(isRecord(existing[name]) ? existing[name] : {}), ...next }));
    changes.push(describe(next, name));
  }
  const content = document.toString({ lineWidth: 120 });
  const preview: SyncPreview = { flows, flowResources: scan.flowResources, content, baseline, sources: scan.sources, changes, warnings, hash: '' };
  preview.hash = previewHash(preview);
  return preview;
}

function assertPreview(preview: SyncPreviewInput): void {
  if (!preview || typeof preview !== 'object' || Array.isArray(preview)) throw new Error('资源同步预览无效，请重新同步预览');
  if (typeof preview.content !== 'string' || typeof preview.baseline !== 'string' || !Array.isArray(preview.flows) || !Array.isArray(preview.sources)) throw new Error('资源同步预览缺少写入内容或校验基线，请重新同步预览');
  if (previewHash({ flows: preview.flows, flowResources: preview.flowResources ?? {}, content: preview.content, baseline: preview.baseline, sources: preview.sources, changes: preview.changes ?? [], warnings: preview.warnings ?? [] }) !== preview.hash) {
    throw new Error('资源同步预览已过期或内容变化，请重新执行同步预览后再应用');
  }
}

/** 先全量校验 config.yaml 与流程文件仍是预览时的基线，再一次性写入。 */
export async function applySync(root: string, preview: SyncPreview | SyncPreviewInput): Promise<SyncApplyResult> {
  assertPreview(preview);
  const { flows, content, baseline, sources } = preview as SyncPreview;
  const file = await projectPath(root, '.spec/config.yaml');
  let current: string;
  try {
    current = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error(`缺少 ${file}，请重新执行同步预览后再应用`, { cause: error });
    throw error;
  }
  if (current !== baseline) throw new Error(`${file} 在预览之后已变化，为避免覆盖手工修改未执行写入，请重新执行同步预览`);
  for (const source of sources) {
    const absolute = await sourcePath(root, source);
    let raw: string;
    try {
      raw = await readFile(absolute, 'utf8');
    } catch (error) {
      throw new Error(`无法重新读取流程文件 ${source.path}，请重新执行同步预览`, { cause: error });
    }
    if (digest(raw) !== source.hash) throw new Error(`流程文件 ${source.path} 在预览之后已变化，请重新执行同步预览`);
  }
  await writeFile(file, content, 'utf8');
  return { path: '.spec/config.yaml', flows, bytes: Buffer.byteLength(content, 'utf8') };
}

function sourcePath(root: string, source: SyncSource): Promise<string> {
  if (!source.path.startsWith('.spec/')) {
    const builtin = path.join(packageRoot, 'assets', 'flows', path.basename(source.path));
    if (path.dirname(builtin) !== path.join(packageRoot, 'assets', 'flows') || !path.extname(builtin)) throw new Error(`内置流程文件路径无效：${source.path}`);
    return Promise.resolve(builtin);
  }
  return projectPath(root, source.path);
}
