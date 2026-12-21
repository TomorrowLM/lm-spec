import type { Condition, FlowNode, Ledger, ResourceItem, NodeResult } from '../storage/ledger/types.ts';
import { selectionFor } from '../project/config/protocol.ts';

export function matches(
  when: Condition | undefined,
  node: FlowNode,
  ledger: Ledger,
  answers: Record<string, unknown>,
  result?: NodeResult
) {
  return Object.entries(when ?? {}).every(([key, expected]) => {
    const [scope, field, , id] = key.split('.');
    const actual =
      scope === 'nodes'
        ? ledger.nodes.find((n) => n.id === field)?.inputAnswers?.[id]
        : scope === 'answers'
        ? answers[field]
        : scope === 'result'
        ? result?.[field as keyof NodeResult]
        : node.conditionValues?.[key];
    return [expected].flat().some((value) => [actual].flat().includes(value));
  });
}

const ref = (i: ResourceItem) => i.type + ':' + i.name;

export function activeNode<T extends Record<string, any>>(
  definition: T,
  ledger: Ledger,
  supplied?: Record<string, unknown>
): T {
  if (definition.protocol !== 2) return definition;
  const node = definition as unknown as FlowNode;
  const answers = supplied ?? ledger.nodes.find((n) => n.id === node.id)?.inputAnswers ?? {};
  const mode = node.resources?.mode ?? 'none';
  const applicable = (item: ResourceItem) => mode !== 'none' && matches(item.when, node, ledger, answers);
  const available = (node.resources?.items ?? []).filter(applicable);
  const chosen = Array.isArray(answers.resources) ? answers.resources : [];
  const selected = available.filter((i) => mode === 'all' || chosen.includes('all') || chosen.includes(ref(i)));
  const active = mode === 'choose' && answers.resources === undefined ? available : selected;
  const effective = { ...answers, resources: selected.map(ref) };
  const inputs = (node.userInputs ?? [])
    .filter((q) => matches(q.when, node, ledger, effective))
    .map((q) =>
      q.source === 'ledger.tasks'
        ? {
            ...q,
            options: ledger.tasks
              .filter((t) => t.status === 'reviewed')
              .map((t) => ({ value: t.id, label: t.title })),
          }
        : q
    );
  const missing = [
    ...(node.missingResources ?? []).filter(applicable),
    ...available.filter((i) => i.required && !selected.includes(i) && answers.resources !== undefined),
  ];
  const resources = selectionFor(active, mode, inputs);
  return {
    ...definition,
    userInputs: inputs,
    missingResources: missing,
    inputAnswers: answers,
    resources: { mode, items: active },
    resourceSelection: resources,
    prerequisites: { skills: resources.skills.map((s) => s.name), mcp: resources.mcp, tools: resources.tools },
    availableResourceIds: available.map(ref),
    resourceInstructions: active
      .filter((i) => i.instructions)
      .map((i) => ({ resource: i.name, instructions: i.instructions })),
  };
}

export function requireResources(node: FlowNode) {
  if (node.missingResources?.length)
    throw Error(
      '必要资源缺失或未选中：' + node.missingResources.map(ref).join('、') + '。请补齐资源或重新选择验收方式'
    );
}

// 可分次提交答案。用户改变选择时自动清除已失效的条件字段。
export function collectAnswers(node: FlowNode, ledger: Ledger, patch: Record<string, unknown>) {
  const answers = { ...node.inputAnswers, ...patch };
  if (node.protocol !== 2) return answers;
  for (const q of node.userInputs ?? []) {
    if (q.id in answers && !activeNode(node, ledger, answers).userInputs?.some((i) => i.id === q.id)) {
      if (Object.hasOwn(patch, q.id)) throw Error('当前条件不允许回答 ' + q.id);
      delete answers[q.id];
    }
  }
  return answers;
}
