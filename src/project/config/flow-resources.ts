import { reconcile } from './protocol.js';
import type { FlowDefinition, PlainObject } from './types.ts';
import { resourceInputs } from './resource-inputs.js';

const NODE_FIELD_ORDER = [
  'id', 'name', 'type', 'presentation', 'dependsOn', 'references', 'execution', 'action', 'lifecycle', 'interactions', 'resources',
  'bugApproval', 'commands', 'forbidParallel', 'mergeChecks', 'sources', 'source', 'confirmRequired',
  'instructions', 'prompt', 'outputs', 'transitions',
];

export function orderFlowNodeFields(flow: FlowDefinition): FlowDefinition {
  const nodes = flow.nodes.map(node => {
    const ordered: PlainObject = {};
    const source: PlainObject = { ...node };
    if (source.lifecycle && typeof source.lifecycle === 'object' && !Array.isArray(source.lifecycle)) {
      const lifecycle: PlainObject = { ...(source.lifecycle as PlainObject) };
      if (lifecycle.start && typeof lifecycle.start === 'object' && !Array.isArray(lifecycle.start)) {
        lifecycle.start = { ...(lifecycle.start as PlainObject), interactions: node.interactions ?? [] };
      }
      // compileProtocol keeps the public nested when/then routing declaration and
      // exposes its normalized form as node.transitions for the controller.
      if (!Object.hasOwn(lifecycle, 'routing') && (node.transitions?.length ?? 0) > 0) lifecycle.routing = node.transitions;
      source.lifecycle = lifecycle;
      delete source.tasks;
      delete source.interactions;
      delete source.transitions;
    }
    const unifiedResources = node.resourceSelection && typeof node.resourceSelection === 'object';
    const derivedFields = unifiedResources ? new Set(['prerequisites', 'resourceInstructions', 'userInputs']) : new Set<string>();
    for (const key of ['conditionValues','inputs','userInputs','resourceSelection','taskSplit','taskTarget','taskExecution','taskRegistrationRouteId','taskSourceRouteId','taskExecutionPolicy','executionModeRequired','prerequisites','resourceInstructions','missingResources']) derivedFields.add(key);
    for (const key of NODE_FIELD_ORDER) if (Object.hasOwn(source, key) && !derivedFields.has(key)) ordered[key] = source[key];
    const extras = Object.keys(source).filter(key => !Object.hasOwn(ordered, key) && !derivedFields.has(key)).sort((a, b) => a.localeCompare(b));
    for (const key of extras) ordered[key] = source[key];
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
    const selection = node.resourceSelection && typeof node.resourceSelection === 'object' ? node.resourceSelection as PlainObject : undefined;
    const selectedSkills = selection && Array.isArray(selection.skills) ? selection.skills.filter((item: any) => skills.has(typeof item === 'string' ? item : String(item?.name))) : undefined;
    const selectedMcps = selection && Array.isArray(selection.mcp) ? selection.mcp.filter((item: any) => mcps.has(typeof item === 'string' ? item : String(item?.server))) : undefined;
    const selectedTools = selection && Array.isArray(selection.tools) ? selection.tools : undefined;
    const validOrderIds = new Set<string>([
      ...(selectedSkills ?? []).map((item: any) => `skill:${typeof item === 'string' ? item : item.name}`),
      ...(selectedMcps ?? []).map((item: any) => `mcp:${typeof item === 'string' ? item : item.server}`),
      ...(selectedTools ?? []).map((name: string) => `tool:${name}`),
    ]);
    const selectionOrder = selection && Array.isArray(selection.order) ? selection.order.filter((id: string) => validOrderIds.has(id)) : undefined;
    const resourceSelection = selection ? {
      ...selection,
      ...(selectedSkills ? { skills: selectedSkills } : {}),
      ...(selectedMcps ? { mcp: selectedMcps } : {}),
      ...(selectedTools ? { tools: selectedTools } : {}),
      ...(selectionOrder ? { order: selectionOrder } : {}),
    } : undefined;
    return {
      ...node,
      prerequisites: next,
      ...(resourceInstructions !== undefined ? { resourceInstructions } : {}),
      ...(resourceSelection ? { resourceSelection, userInputs: resourceInputs(resourceSelection) } : {}),
      ...(resourceSelection ? reconcile(node,resourceSelection) : {}),
    };
  });
  return { ...flow, nodes };
}
