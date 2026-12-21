import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument, isMap, isScalar, isSeq, type Document } from 'yaml';
import { packageRoot, projectPath, resolveVariables, type PlainObject } from '../config/index.js';

export interface PrunedDeclaration {
  flow: string;
  node: string;
  kind: 'skill' | 'mcp';
  name: string;
  reason: string;
}

export interface PruneResult {
  /** 需要写入项目 .spec/flows/<name>.yaml 的内容；无剔除时为 null。 */
  content: string | null;
  removed: PrunedDeclaration[];
  display: string;
}

async function flowSource(root: string, name: string): Promise<{ absolute: string; display: string }> {
  const override = await projectPath(root, `.spec/flows/${name}.yaml`);
  try {
    await readFile(override);
    return { absolute: override, display: `.spec/flows/${name}.yaml` };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return { absolute: path.join(packageRoot, 'assets', 'flows', `${name}.yaml`), display: `lm-spec 内置 ${name}.yaml` };
  }
}

function resourceName(item: unknown): string | null {
  if (isScalar(item)) return typeof item.value === 'string' ? item.value : null;
  if (isMap(item)) {
    const value = item.get('name') ?? item.get('server');
    return typeof value === 'string' ? value : null;
  }
  if (item && typeof item === 'object' && ('name' in (item as PlainObject) || 'server' in (item as PlainObject))) {
    const value = (item as PlainObject).name ?? (item as PlainObject).server;
    return typeof value === 'string' ? value : null;
  }
  return null;
}

/**
 * 从流程 YAML 中剔除不可用的技能与 MCP 声明。
 * 用 Document 就地删除节点，保留注释与其余结构；没有任何剔除时不产生文件内容。
 */
export async function pruneFlowResources(
  root: string,
  name: string,
  missingSkills: Set<string>,
  missingMcps: Set<string>,
  excludedSkills: Set<string> = new Set(),
  excludedMcps: Set<string> = new Set(),
  projectVars: PlainObject = {},
): Promise<PruneResult> {
  const source = await flowSource(root, name);
  const raw = await readFile(source.absolute, 'utf8');
  const document: Document.Parsed = parseDocument(raw, { keepSourceTokens: true });
  const data = document.toJS() as PlainObject;
  const flowVars = data?.variables && typeof data.variables === 'object' && !Array.isArray(data.variables) ? data.variables as PlainObject : {};
  const removed: PrunedDeclaration[] = [];
  const nodes = document.get('nodes');
  if (!isSeq(nodes)) return { content: null, removed, display: source.display };

  for (const node of nodes.items) {
    if (!isMap(node)) continue;
    const nodeId = resolveVariables(String(node.get('id') ?? ''), projectVars, flowVars);
    const resources = node.get('resources');
    const items = isMap(resources) ? resources.get('items') : undefined;
    if (!isSeq(items)) continue;
    for (let index = items.items.length - 1; index >= 0; index--) {
      const item = items.items[index];
      if (!isMap(item)) continue;
      const kind = item.get('type');
      if (kind !== 'skill' && kind !== 'mcp') continue;
      const rawName = resourceName(item);
      const resource = rawName ? resolveVariables(rawName, projectVars, flowVars) : null;
      if (!resource) continue;
      const missing = kind === 'skill' ? missingSkills : missingMcps;
      const excluded = kind === 'skill' ? excludedSkills : excludedMcps;
      if (!missing.has(resource) && !excluded.has(resource)) continue;
      items.items.splice(index, 1);
      removed.push({
        flow: name,
        node: nodeId,
        kind,
        name: resource,
        reason: excluded.has(resource)
          ? `用户未选择${kind === 'skill' ? '该技能' : '该 MCP'}`
          : kind === 'skill'
            ? '项目与公共 .agents/skills 下都没有该技能'
            : '宿主 MCP 配置中没有该服务',
      });
    }
  }

  return { content: removed.length ? document.toString() : raw, removed, display: source.display };
  // 总是写出项目流程副本，即使无剔除项；这是 init 中流程文件写入的唯一路径。
}
