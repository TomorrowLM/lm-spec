import type { FlowDefinition, PlainObject } from './types.ts';

const NODE_FIELD_ORDER = [
  'id', 'name', 'type', 'execution', 'dependsOn', 'taskSplit', 'taskTarget', 'taskExecution', 'resourceSelection',
  'commands', 'forbidParallel', 'mergeChecks', 'sources', 'source', 'confirmRequired', 'onReject',
  'inputs', 'prerequisites', 'resourceInstructions', 'instructions', 'prompt', 'outputs',
];

export function orderFlowNodeFields(flow: FlowDefinition): FlowDefinition {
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
  return new Set(Array.isArray(resources[kind]) ? resources[kind].filter((item: unknown): item is string => typeof item === 'string') : []);
}

/** Keep only resources available in the merged config; undeclared dependencies are excluded from execution cache. */
export function filterFlow(flow: FlowDefinition, skills: Set<string>, mcps: Set<string>): FlowDefinition {
  const nodes = flow.nodes.map(node => {
    const prerequisites = node.prerequisites;
    if (!prerequisites || typeof prerequisites !== 'object' || Array.isArray(prerequisites)) {
      return Array.isArray(node.resourceInstructions) ? { ...node, resourceInstructions: [] } : node;
    }
    const next: PlainObject = { ...prerequisites };
    if (Array.isArray(next.skills)) next.skills = next.skills.filter((item: unknown) => typeof item === 'string' && skills.has(item));
    if (Array.isArray(next.mcp)) next.mcp = next.mcp.filter((item: unknown) => {
      const server = typeof item === 'string' ? item : item && typeof item === 'object' && typeof (item as PlainObject).server === 'string'
        ? (item as PlainObject).server : '';
      return Boolean(server) && mcps.has(server);
    });
    const allowed = new Set<string>([
      ...(next.skills ?? []),
      ...(next.mcp ?? []).map((item: any) => typeof item === 'string' ? item : item.server),
    ]);
    const resourceInstructions = Array.isArray(node.resourceInstructions)
      ? node.resourceInstructions.filter((item: PlainObject) => allowed.has(item.resource))
      : node.resourceInstructions;
    return { ...node, prerequisites: next, ...(resourceInstructions !== undefined ? { resourceInstructions } : {}) };
  });
  return { ...flow, nodes };
}
