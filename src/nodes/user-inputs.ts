import { activeNode, requireResources } from './conditions.ts';
import type { FlowNode, Ledger, UserInputDefinition } from '../storage/ledger/types.ts';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function resourceIds(node: FlowNode): Set<string> {
  if (Array.isArray((node as any).availableResourceIds)) return new Set(['all','none',...(node as any).availableResourceIds]);
  const prereq = isObject((node as any).prerequisites) ? (node as any).prerequisites : {};
  const skills = Array.isArray(prereq.skills) ? prereq.skills.map((item: any) => typeof item === 'string' ? item : item?.name).filter(Boolean).map((name: string) => `skill:${name}`) : [];
  const mcps = Array.isArray(prereq.mcp) ? prereq.mcp.map((item: any) => typeof item === 'string' ? item : item?.server).filter(Boolean).map((name: string) => `mcp:${name}`) : [];
  const tools = Array.isArray(prereq.tools) ? prereq.tools.filter((item: unknown): item is string => typeof item === 'string' && Boolean(item)).map((name: string) => `tool:${name}`) : [];
  return new Set(['all', 'none', ...skills, ...mcps, ...tools]);
}

function resourceMode(node: FlowNode): string | undefined {
  if (node.resourceSelection === true) return 'choose';
  if (node.resourceSelection && typeof node.resourceSelection === 'object') return node.resourceSelection.mode;
  return undefined;
}

function inputRequired(node: FlowNode, input: UserInputDefinition, answers: Record<string, unknown>, requireAll: boolean): boolean {
  if (input.required === false) return false;
  if (!input.whenResourceSelected) return true;
  const mode = resourceMode(node);
  if (mode === 'none') return false;
  if (mode === 'all' || mode === undefined) return true;
  const selected = answers.resources;
  if (selected === undefined) return requireAll;
  return Array.isArray(selected) && (selected.includes('all') || selected.includes(input.whenResourceSelected));
}

export function validateNodeAnswers(node: FlowNode, answers: Record<string, unknown>, requireAll = true): void {
  if (!isObject(answers)) throw new Error('答案必须是 JSON 对象');
  const definitions = Array.isArray(node.userInputs) ? node.userInputs : [];
  const allowed = new Set(definitions.map(item => item.id));
  const hasResourceQuestion = resourceMode(node) === 'choose' && resourceIds(node).size > 2;
  if (hasResourceQuestion) allowed.add('resources');
  for (const key of Object.keys(answers)) if (!allowed.has(key)) throw new Error(`节点 ${node.id} 未声明输入项：${key}`);

  for (const definition of definitions) {
    const value = answers[definition.id];
    const required = inputRequired(node, definition, answers, requireAll);
    if (value === undefined || value === null || value === '') {
      if (requireAll && required) throw new Error(`缺少必填项：${definition.label} (${definition.id})`);
      continue;
    }
    if (definition.type === 'number' && !Number.isFinite(value)) throw Error(definition.id+' 必须为数字');
    if (['text','textarea','file'].includes(definition.type) && (typeof value !== 'string' || !value.trim())) throw new Error(`${definition.id} 必须是文本`);
    if (definition.type === 'confirm' && typeof value !== 'boolean') throw new Error(`${definition.id} 必须是 true 或 false`);
    if (definition.type === 'select' || definition.type === 'multiSelect') {
      const values = definition.type === 'select' ? [value] : value;
      if (!Array.isArray(values) || values.some(item => typeof item !== 'string')) throw new Error(`${definition.id} 选项值格式无效`);
      if (definition.type === 'select' && typeof value !== 'string') throw new Error(`${definition.id} 必须选择一个选项`);
      if (definition.type === 'multiSelect' && required && !values.length) throw Error(definition.id+' 不能为空');
      if (definition.type === 'multiSelect' && new Set(values).size !== values.length) throw new Error(`${definition.id} 不能重复选择`);
      const options = new Set((definition.options ?? []).map(item => item.value));
      if (values.some(item => !options.has(item))) throw new Error(`${definition.id} 包含未声明的选项`);
    }
  }

  if (hasResourceQuestion) {
    const values = answers.resources;
    if (values === undefined) {
      if (requireAll) throw new Error('尚未回答资源选择项：resources');
    } else {
      if (!Array.isArray(values) || !values.length || values.some(item => typeof item !== 'string')) throw new Error('resources 必须是字符串列表');
      if (new Set(values).size !== values.length || values.some(item => !resourceIds(node).has(item))) throw new Error('resources 包含重复或未声明的资源选项');
      if (values.includes('all') && values.length !== 1 || values.includes('none') && values.length !== 1) throw new Error('resources 的 all 和 none 必须单独选择');
    }
  }
}

export function missingNodeInputs(node: FlowNode): string[] {
  if (['completed', 'reviewed', 'confirmed', 'rejected'].includes(node.status ?? '')) return [];
  const answers = node.inputAnswers ?? {};
  const missing: string[] = [];
  if (resourceMode(node) === 'choose' && resourceIds(node).size > 2 && answers.resources === undefined) missing.push('resources');
  for (const item of node.userInputs ?? []) if (inputRequired(node, item, answers, true) && (answers[item.id] === undefined || answers[item.id] === null || answers[item.id] === '')) missing.push(item.id);
  return missing;
}

/** Return answers from this node and all of its declared prerequisites. */
export function nodeInputContext(ledger: Ledger, nodeId: string): Record<string, Record<string, unknown>> {
  const byId = new Map(ledger.nodes.map(node => [node.id, node]));
  const found: Record<string, Record<string, unknown>> = {};
  const visit = (id: string, seen = new Set<string>()): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = byId.get(id);
    if (!node) return;
    for (const dependency of node.dependsOn ?? []) visit(dependency, seen);
    if (node.inputAnswers && Object.keys(node.inputAnswers).length) found[id] = node.inputAnswers;
  };
  visit(nodeId);
  return found;
}

export function assertNodeInputsComplete(ledger: Ledger, nodeId: string): void {
  const byId = new Map(ledger.nodes.map(node => [node.id, node]));
  const visit = (id: string, seen = new Set<string>()): void => {
    if (seen.has(id)) return;
    seen.add(id);
    const node = byId.get(id);
    if (!node) return;
    for (const dependency of node.dependsOn ?? []) {
      if (ledger.mergeWindow?.includes(id) && ledger.mergedApprovals?.includes(dependency)) continue;
      visit(dependency,seen);
    }
    if (['completed', 'reviewed', 'confirmed', 'rejected'].includes(node.status ?? '')) return;
    const answers = node.inputAnswers ?? {};
    const active = activeNode(node,ledger);
    requireResources(active);
    const missing = missingNodeInputs(active);
    if (missing.length) throw new Error(`节点 ${id} 缺少必填用户输入：${missing.join('、')}`);
    validateNodeAnswers(active, answers, false);
  };
  visit(nodeId);
}

export function describeInputDefinitions(definitions: UserInputDefinition[]): string[] {
  return definitions.map(item => `${item.id}: ${item.label} (${item.type}${item.required === false ? ', optional' : ', required'})`);
}
