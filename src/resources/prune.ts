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

function serverName(item: unknown): string | null {
  if (isScalar(item)) return typeof item.value === 'string' ? item.value : null;
  if (isMap(item)) {
    const value = item.get('server');
    return typeof value === 'string' ? value : null;
  }
  if (item && typeof item === 'object' && 'server' in (item as PlainObject)) {
    const value = (item as PlainObject).server;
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
    const prerequisites = node.get('prerequisites');
    if (!isMap(prerequisites)) continue;

    const skills = prerequisites.get('skills');
    if (isSeq(skills)) {
      for (let index = skills.items.length - 1; index >= 0; index--) {
        const item = skills.items[index];
        const skill = isScalar(item) && typeof item.value === 'string' ? resolveVariables(item.value, projectVars, flowVars) : null;
        if (!skill || (!missingSkills.has(skill) && !excludedSkills.has(skill))) continue;
        skills.items.splice(index, 1);
        removed.push({ flow: name, node: nodeId, kind: 'skill', name: skill, reason: excludedSkills.has(skill) ? '用户未选择该技能' : '项目与公共 .agents/skills 下都没有该技能' });
      }
      if (skills.items.length === 0) prerequisites.delete('skills');
    }

    const mcps = prerequisites.get('mcp');
    if (isSeq(mcps)) {
      for (let index = mcps.items.length - 1; index >= 0; index--) {
        const rawServer = serverName(mcps.items[index]);
        const server = rawServer ? resolveVariables(rawServer, projectVars, flowVars) : null;
        if (!server || (!missingMcps.has(server) && !excludedMcps.has(server))) continue;
        mcps.items.splice(index, 1);
        removed.push({ flow: name, node: nodeId, kind: 'mcp', name: server, reason: excludedMcps.has(server) ? '用户未选择该 MCP' : '宿主 MCP 配置中没有该服务' });
      }
      if (mcps.items.length === 0) prerequisites.delete('mcp');
    }

    const resourceInstructions = node.get('resourceInstructions');
    if (isSeq(resourceInstructions)) {
      const removedNames = new Set(removed.filter(item => item.node === nodeId).map(item => item.name));
      for (let index = resourceInstructions.items.length - 1; index >= 0; index--) {
        const item = resourceInstructions.items[index];
        if (isMap(item) && removedNames.has(String(item.get('resource') ?? ''))) resourceInstructions.items.splice(index, 1);
      }
      if (!resourceInstructions.items.length) node.delete('resourceInstructions');
    }

    // prerequisites 被清空后一并移除，避免留下空壳声明。
    if (prerequisites.items.length === 0) node.delete('prerequisites');
  }

  return { content: removed.length ? document.toString() : raw, removed, display: source.display };
  // 总是写出项目流程副本，即使无剔除项；这是 init 中流程文件写入的唯一路径。
}
