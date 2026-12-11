import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { loadProject, projectPath, type FlowDefinition, type PlainObject } from './index.js';

/** Agent 读的合并结果缓存；由 CLI 生成并覆盖，不手工编辑。 */
export const CACHE_DIR = '.spec/.cache';
export const CONFIG_CACHE_PATH = `${CACHE_DIR}/config.yaml`;
export const FLOW_CACHE_DIR = `${CACHE_DIR}/flow`;

// Stable field order for cached node declarations. Fields not yet known to lm-spec follow alphabetically.
const NODE_FIELD_ORDER = [
  'id', 'name', 'type', 'execution', 'dependsOn', 'taskSplit', 'taskTarget', 'taskExecution', 'resourceSelection',
  'commands', 'forbidParallel', 'mergeChecks', 'sources', 'source', 'confirmRequired', 'onReject',
  'inputs', 'prerequisites', 'resourceInstructions', 'instructions', 'prompt', 'outputs',
];

function orderFlowNodeFields(flow: FlowDefinition): FlowDefinition {
  const nodes = flow.nodes.map(node => {
    const ordered: PlainObject = {};
    for (const key of NODE_FIELD_ORDER) if (Object.hasOwn(node, key)) ordered[key] = node[key];
    const extras = Object.keys(node).filter(key => !Object.hasOwn(ordered, key)).sort((a, b) => a.localeCompare(b));
    for (const key of extras) ordered[key] = node[key];
    return ordered;
  });
  return { ...flow, nodes };
}

export function resourceSet(config: PlainObject, kind: 'skills' | 'mcps'): Set<string> {
  const resources = config.resources && typeof config.resources === 'object' && !Array.isArray(config.resources)
    ? config.resources as PlainObject
    : {};
  return new Set(Array.isArray(resources[kind]) ? resources[kind].filter((item): item is string => typeof item === 'string') : []);
}

/** 只按合并后的 resources 过滤节点声明；config 没有的 skill/MCP 不进入执行模板。 */
export function filterFlow(flow: FlowDefinition, skills: Set<string>, mcps: Set<string>): FlowDefinition {
  const nodes = flow.nodes.map(node => {
    const prerequisites = node.prerequisites;
    if (!prerequisites || typeof prerequisites !== 'object' || Array.isArray(prerequisites)) {
      return Array.isArray(node.resourceInstructions) ? { ...node, resourceInstructions: [] } : node;
    }
    const next: PlainObject = { ...prerequisites };
    if (Array.isArray(next.skills)) next.skills = next.skills.filter(item => typeof item === 'string' && skills.has(item));
    if (Array.isArray(next.mcp)) {
      next.mcp = next.mcp.filter(item => {
        const server = typeof item === 'string' ? item : item && typeof item === 'object' && typeof (item as PlainObject).server === 'string'
          ? (item as PlainObject).server
          : '';
        return Boolean(server) && mcps.has(server);
      });
    }
    const allowed = new Set([...(next.skills ?? []), ...(next.mcp ?? []).map((item: any) => typeof item === 'string' ? item : item.server)]);
    const resourceInstructions = Array.isArray(node.resourceInstructions) ? node.resourceInstructions.filter((item: PlainObject) => allowed.has(item.resource)) : node.resourceInstructions;
    return { ...node, prerequisites: next, ...(resourceInstructions !== undefined ? { resourceInstructions } : {}) };
  });
  return { ...flow, nodes };
}

/**
 * 重建 `.spec/.cache/config.yaml` 与每个启用流程的 `.spec/.cache/flow/<name>.yaml`。
 * cacheFlow 只写入本次刷新的流程，用于 config user 等命令补建缓存；不用于把所有流程全部重生成。
 */
export async function refreshCache(root: string, options: { cacheFlow?: string } = {}): Promise<{ configPath: string; flowPaths: string[] }> {
  const project = await loadProject(root);
  const configDir = await projectPath(root, CACHE_DIR);
  const flowDir = await projectPath(root, FLOW_CACHE_DIR);
  await mkdir(configDir, { recursive: true });
  await mkdir(flowDir, { recursive: true });

  const configPath = path.join(configDir, 'config.yaml');
  await writeFile(configPath, stringify(project.config, { lineWidth: 120, indent: 2 }), 'utf8');

  const enabled = new Set(project.config.flows.enabled);
  const stale = await readdir(flowDir, { withFileTypes: true });
  for (const entry of stale) {
    if (entry.isFile() && entry.name.endsWith('.yaml') && !enabled.has(entry.name.slice(0, -5))) {
      await rm(path.join(flowDir, entry.name), { force: true });
    }
  }

  const skills = resourceSet(project.config as unknown as PlainObject, 'skills');
  const mcps = resourceSet(project.config as unknown as PlainObject, 'mcps');
  const flowPaths: string[] = [];
  const names = options.cacheFlow
    ? [options.cacheFlow]
    : project.config.flows.enabled;
  if (options.cacheFlow && !project.config.flows.enabled.includes(options.cacheFlow)) {
    throw new Error(`流程 ${options.cacheFlow} 未在合并配置的 flows.enabled 中启用，无法写入缓存`);
  }
  for (const name of names) {
    // 传入整个合并配置树：{output.features.dir} 等占位符在缓存里已解析为实际值。
    const flow = orderFlowNodeFields(filterFlow(project.flows[name], skills, mcps));
    const file = path.join(flowDir, `${name}.yaml`);
    await writeFile(file, stringify(flow, { lineWidth: 120, indent: 2 }), 'utf8');
    flowPaths.push(`${FLOW_CACHE_DIR}/${name}.yaml`);
  }
  return { configPath: CONFIG_CACHE_PATH, flowPaths };
}
