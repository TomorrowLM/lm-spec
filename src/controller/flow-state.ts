import { activeNode } from '../nodes/shared/conditions.js';
import { codeCheckCompletionHint, codeCheckCompletionPolicy } from '../nodes/code-check.js';
import type { FlowDefinition, PlainObject } from '../project/config/index.js';
import type { FlowNode, Ledger, NodeStatus, NodeReport, Task } from '../storage/ledger/types.js';
import { missingNodeInputs } from '../nodes/shared/inputs.js';
import { renderFlowAction, type FlowActionPrompt } from '../prompts/flow-actions.ts';

export interface NodeView {
  id: string;
  name: string;
  type: string;
  executionMode?: 'inline' | 'subagent';
  parallel?: boolean;
  executionGroup?: string;
  runId?: string;
  status: NodeStatus;
  report?: NodeReport;
  dependsOn: string[];
  tasks: Task[];
  waitingOn: string;
  hint: string;
}

export interface FlowView {
  nodes: NodeView[];
  flowStatus: 'running' | 'waiting_confirmation' | 'blocked' | 'failed' | 'rejected' | 'completed';
  nextActions: string[];
  /** 轻量路径合并为一组的确认点；组内一次 confirm 全部通过。非合并时为空。 */
  mergedGroup: string[];
}

export interface PendingTaskRequestView {
  id: string;
  nodeId: string;
  kind: string;
}

const REVIEWED_NODE_STATUSES = ['reviewed', 'confirmed'];
const isTaskExecutor = (node: PlainObject): boolean => node.taskExecution === true || (node.taskSplit === true && node.taskTarget === undefined);

/**
 * 按流程与需求级别计算合并评审计划，供 `start` 写入账本。
 * mergedApprovals＝classify.lightweight.mergeApprovals 中真实存在的 human 节点；
 * mergeWindow＝这些确认点及其祖先节点，窗口内允许把组内确认点延后到同一次评审，
 * 窗口外（例如实现任务）仍必须等确认点 confirmed，因此 HARD-GATE 不因合并而放宽。
 */
export function mergePlan(flow: FlowDefinition, level?: string): { mergedApprovals: string[]; mergeWindow: string[] } {
  if (level !== 'lightweight') return { mergedApprovals: [], mergeWindow: [] };
  const byId = new Map((flow.nodes ?? []).map(node => [node.id, node]));
  const declared = flow.classify?.lightweight?.mergeApprovals ?? [];
  const mergedApprovals = declared.filter((id: string) => byId.get(id)?.type === 'human');
  const window = new Set<string>(mergedApprovals);
  const walkUp = (id: string): void => {
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (window.has(dep)) continue;
      window.add(dep); walkUp(dep);
    }
  };
  for (const id of mergedApprovals) walkUp(id);
  return { mergedApprovals, mergeWindow: [...window] };
}

/** 依赖先于节点本身出现，保证推导顺序稳定。 */
function topoOrder(views: Map<string, NodeView>): string[] {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const order: string[] = [];
  function visit(id: string): void {
    if (visited.has(id) || visiting.has(id)) return;
    visiting.add(id);
    for (const dependency of views.get(id)?.dependsOn ?? []) if (views.has(dependency)) visit(dependency);
    visiting.delete(id);
    visited.add(id);
    order.push(id);
  }
  for (const id of views.keys()) visit(id);
  return order;
}

function taskAggregate(tasks: Task[]): NodeStatus {
  if (!tasks.length) return 'pending';
  if (tasks.some(task => task.status === 'blocked')) return 'blocked';
  if (tasks.some(task => task.status === 'failed')) return 'failed';
  if (tasks.some(task => task.status === 'rework_requested')) return 'running';
  if (tasks.some(task => task.status === 'running')) return 'running';
  if (tasks.every(task => task.status === 'reviewed')) return 'reviewed';
  if (tasks.some(task => task.status === 'completed')) return 'completed';
  return 'pending';
}

export function deriveFlowView(ledger: Ledger, flow: FlowDefinition, pendingRequests: PendingTaskRequestView[] = []): FlowView {
  const nodes = ledger.nodes as PlainObject[];
  const definitions = new Map((flow.nodes ?? []).map(node => [node.id, node]));
  const views = new Map<string, NodeView>();
  for (const node of nodes) {
    const definition = definitions.get(node.id) ?? {};
    const tasks = ledger.tasks.filter(task => task.nodeId === node.id);
    views.set(node.id, {
      id: node.id,
      name: definition.name ?? node.name ?? node.id,
      type: definition.type ?? node.type ?? '',
      executionMode: (definition.execution as PlainObject | undefined)?.mode as 'inline' | 'subagent' | undefined,
      parallel: (definition.execution as PlainObject | undefined)?.parallel === true,
      executionGroup: (definition.execution as PlainObject | undefined)?.group as string | undefined,
      runId: node.runId as string | undefined,
      status: (node.status ?? 'pending') as NodeStatus,
      report: node.report as NodeReport | undefined,
      dependsOn: definition.dependsOn ?? node.dependsOn ?? [],
      tasks,
      waitingOn: '',
      hint: '',
    });
  }

  const group = ledger.mergedApprovals ?? [];
  const window = new Set(ledger.mergeWindow ?? []);
  const isGroupApproval = (id: string): boolean => group.includes(id) && views.get(id)?.type === 'human';
  // 合并窗口内的节点把组内确认点延后到同一次评审；窗口外的节点仍按确认点门禁。
  const gatingDeps = (view: NodeView): string[] => (window.has(view.id) ? view.dependsOn.filter(id => !isGroupApproval(id)) : view.dependsOn);
  const dependencyComplete = (id: string): boolean => {
    const dependency = views.get(id);
    if (!dependency) return false;
    if (REVIEWED_NODE_STATUSES.includes(dependency.status)) return true;
    // 普通阶段完成 outputs 校验即可解锁；编码 task 节点必须等所有任务 reviewed。
    return dependency.status === 'completed' && !isTaskExecutor(definitions.get(id) ?? {});
  };
  const dependenciesSatisfied = (view: NodeView): boolean => gatingDeps(view).every(dependencyComplete);
  const sequence = topoOrder(views);

  // 第一遍：先推导执行节点。组内确认点在第一遍按未完成对待，因此下游（如实现任务）不会被合并评审放宽。
  for (const id of sequence) {
    const view = views.get(id)!;
    const definition = definitions.get(id) ?? {};
    if (view.type === 'human') continue;
    if (!view.tasks.length && ['failed','blocked'].includes(view.status)) {
      view.hint=ledger.nodes.find(n=>n.id===id)?.result?.reason ?? '请处理阻塞后重新提交输入';
      continue;
    }
    // guide.sync action 没有任务，完成依据是已确认写入的项目地图。
    if (view.type === 'action' && (ledger.nodes.find(item => item.id === id)?.appliedTargets?.length ?? 0) > 0) {
      view.status = 'reviewed';
      view.hint = '项目地图已确认写入';
      continue;
    }
    const recordedNode = ledger.nodes.find(item => item.id === id);
    if (view.type !== 'human' && !isTaskExecutor(definition) && view.tasks.length === 0 && recordedNode?.status === 'completed') {
      view.status = 'completed';
      view.hint = `阶段已完成${recordedNode.completedOutputs?.length ? `；输出 ${recordedNode.completedOutputs.join('、')}` : ''}`;
      continue;
    }
    if (view.type === 'code-check' && recordedNode?.status === 'running') {
      view.status = 'running';
      view.report = recordedNode.report;
      view.hint = recordedNode.report
        ? '子代理审查报告已写入账本，等待主 Agent 核对并完成节点'
        : '子代理只读审查执行中，等待宿主通知或账本报告';
      continue;
    }
    const aggregate = taskAggregate(view.tasks);
    if (view.tasks.length && aggregate !== 'pending') view.status = aggregate;
    else if (!dependenciesSatisfied(view)) { view.status = 'pending'; view.waitingOn = gatingDeps(view).filter(dep => !dependencyComplete(dep)).map(dep => views.get(dep)?.name ?? dep).join('、'); view.hint = `依赖 ${view.waitingOn}`; }
    else {
      view.status = 'ready';
      if (view.type === 'action') view.hint = '整理项目指南变更，经 lm-spec guide preview / apply 确认后落库';
      else if (definition.taskExecution === true && view.tasks.length === 0) view.hint = '等待任务拆分节点登记归属此节点的编码 task';
      else if (['agent', 'code-check'].includes(view.type) && !isTaskExecutor(definition)) {
        const execution = (definition.execution ?? {}) as PlainObject;
        const parallelGroup = execution.parallel === true ? execution.group : undefined;
        const parallelPeers = parallelGroup
          ? [...definitions.values()].filter(item => (item.execution as PlainObject | undefined)?.group === parallelGroup && item.id !== view.id).map(item => item.name ?? item.id)
          : [];
        const modeLabel = view.type === 'code-check'
          ? `代码检查节点${execution.mode === 'subagent' ? '（子代理）' : ''}`
          : execution.mode === 'subagent' ? '子代理阶段' : '执行阶段';
        const completionHint = view.type === 'code-check'
          ? codeCheckCompletionHint(view.id, codeCheckCompletionPolicy(definition))
          : `写入 outputs 后运行 lm-spec node complete ${view.id}`;
        view.hint = `${modeLabel}；${completionHint}${parallelPeers.length ? `；并行组 ${parallelGroup}（同时执行：${parallelPeers.join('、')}）` : ''}`;
      }
      else if (group.length && window.has(view.id) && view.dependsOn.some(isGroupApproval)) view.hint = '轻量路径：可与合并确认点一起评审';
    }
  }

  if (pendingRequests.length) {
    const requestNodes = new Set(pendingRequests.map(request => request.nodeId));
    const invalidated = new Set(requestNodes);
    let size: number;
    do {
      size = invalidated.size;
      for (const node of views.values()) if (node.dependsOn.some(id => invalidated.has(id))) invalidated.add(node.id);
    } while (size !== invalidated.size);
    for (const request of pendingRequests) {
      const view = views.get(request.nodeId);
      if (view) {
        view.status = 'running';
        view.hint = `待处理用户请求 ${request.id}；先更新需求文档并登记新 task`;
      }
    }
    for (const id of invalidated) {
      if (requestNodes.has(id)) continue;
      const view = views.get(id);
      if (view) {
        view.status = 'pending';
        view.hint = '上游编码节点有待处理用户请求，完成登记后重新评估';
      }
    }
  }

  // 第二遍：推导确认节点。合并组整组一起进入待确认，用户一次评审需求、方案与计划。
  const groupSourcesReady = group.length > 0 && group.every(id => {
    const view = views.get(id)!;
    if (['confirmed', 'rejected'].includes(view.status)) return true;
    const source = gatingDeps(view);
    return source.length > 0 && source.every(dep => dependencyComplete(dep));
  });
  for (const id of sequence) {
    const view = views.get(id)!;
    if (view.type !== 'human') continue;
    if (['confirmed', 'rejected'].includes(view.status)) {
      const decided = ledger.nodes.find(item => item.id === view.id);
      view.hint = `已由主 Agent 给出结论：${view.status}${decided?.decisionNote ? `（${decided.decisionNote}）` : ''}`;
      continue;
    }
    const source = gatingDeps(view).map(dep => views.get(dep)!).filter(Boolean);
    if (isGroupApproval(view.id)) {
      view.status = groupSourcesReady ? 'waiting' : 'pending';
      view.waitingOn = view.status === 'waiting'
        ? group.filter(item => item !== view.id).map(item => views.get(item)?.name ?? item).join('、')
        : source.filter(node => !dependencyComplete(node.id)).map(node => node.name).join('、');
      view.hint = view.status === 'waiting'
        ? (group.length > 1 ? `与 ${view.waitingOn} 合并为一次确认` : `等待确认：${view.name}`)
        : `依赖 ${view.waitingOn}`;
      continue;
    }
    if (view.status==="blocked") continue;
    const ready = source.every(node => dependencyComplete(node.id));
    view.status = ready ? 'waiting' : 'pending';
    view.waitingOn = ready ? '' : view.dependsOn.filter(dep => !dependencyComplete(dep)).map(dep => views.get(dep)?.name ?? dep).join('、');
    view.hint = ready ? `等待确认：${view.name}` : `依赖 ${view.waitingOn}`;
  }

  const ordered = [...views.values()];
  for (const view of ordered) {
    if (view.status !== 'ready') continue;
    const definition = definitions.get(view.id) ?? {};
    const recorded = ledger.nodes.find(item => item.id === view.id);
    const missing = missingNodeInputs(activeNode({ ...recorded, ...definition } as FlowNode,ledger));
    if (missing.length) view.hint = `开始前先收集必填输入：${missing.join('、')}；运行 lm-spec node prompt ${view.id}`;
  }
  const waiting = ordered.filter(node => node.status === 'waiting');
  const blocked = ordered.filter(node => ['blocked', 'failed'].includes(node.status));
  const active = ordered.filter(node => ['ready', 'running'].includes(node.status));
  const finished = ordered.filter(node => dependencyComplete(node.id) || node.status === 'waiting');

  // A human rejection is terminal for this design: keep its ledger evidence,
  // but do not expose downstream work as actionable or leave the flow running.
  const rejected = ordered.some(node => node.type === 'human' && node.status === 'rejected');
  if (rejected) {
    for (const node of ordered) {
      if (node.status === 'ready' || node.status === 'waiting') {
        node.status = 'pending';
        node.hint = '当前需求已被用户拒绝，流程已终止';
      }
    }
    return { nodes: ordered, flowStatus: 'rejected', nextActions: [], mergedGroup: group.filter(id => views.get(id)?.status === 'waiting') };
  }

  let flowStatus: FlowView['flowStatus'] = 'running';
  if (waiting.length) flowStatus = 'waiting_confirmation';
  if (blocked.length) flowStatus = blocked.some(node => node.status === 'failed') ? 'failed' : 'blocked';
  if (!waiting.length && !blocked.length && !active.length && finished.length === ordered.length) flowStatus = 'completed';

  const nextActions: string[] = [];
  const addAction = (action: FlowActionPrompt): void => { nextActions.push(renderFlowAction(action)); };
  // 合并组一次性给出一个确认动作，避免用户被同一批内容反复追问。
  const pendingGroup = group.filter(id => views.get(id)?.status === 'waiting');
  const handled = new Set(pendingGroup.length > 1 ? pendingGroup : []);
  if (pendingGroup.length > 1) {
    for (const id of pendingGroup) addAction({ kind: 'node-prompt', nodeId: id, designId: ledger.designId, mode: 'handle' });
    addAction({ kind: 'group-confirm', nodeIds: pendingGroup });
  }
  for (const node of waiting) {
    if (handled.has(node.id)) continue;
    if (node.type==='human') {
      addAction({ kind: 'node-prompt', nodeId: node.id, mode: 'human-input' });
      continue;
    }
    addAction({ kind: 'node-prompt', nodeId: node.id, designId: ledger.designId, mode: 'confirm' });
  }
  for (const node of blocked) addAction(!node.tasks.length
    ? { kind: 'resume-node-input', nodeId: node.id, hint: node.hint }
    : { kind: 'blocked-tasks', nodeName: node.name });
  for (const node of active.filter(item => item.status === 'ready' && ['agent', 'code-check'].includes(item.type))) {
    const definition = definitions.get(node.id) ?? {};
    const effective=activeNode({ ...ledger.nodes.find(n=>n.id===node.id), ...definition } as FlowNode,ledger);
    if (missingNodeInputs(effective).length || effective.missingResources?.length) {
      addAction({ kind: 'node-prompt', nodeId: node.id, designId: ledger.designId, mode: 'collect-inputs' });
      continue;
    }
    if (definition.taskSplit === true && (typeof definition.taskTarget === 'string' || !node.tasks.length)) addAction({ kind: 'node-prompt', nodeId: node.id, designId: ledger.designId, mode: 'plan-tasks',
      ...(typeof definition.taskTarget === 'string' ? { taskTarget: definition.taskTarget } : {}) });
    else if (definition.taskExecution === true && !node.tasks.length) addAction({ kind: 'wait-task-split', nodeId: node.id });
    else if (definition.taskExecution === true) {
      const recorded = ledger.nodes.find(item => item.id === node.id);
      const missing = missingNodeInputs(activeNode({ ...recorded, ...definition } as FlowNode,ledger));
      if (missing.length) addAction({ kind: 'node-prompt', nodeId: node.id, designId: ledger.designId, mode: 'collect-and-dispatch', missingInputs: missing });
      else for (const task of node.tasks.filter(item => item.status === 'pending')) addAction({ kind: 'dispatch-task', taskId: task.id });
    }
    else if (node.type === 'code-check') {
      const policy = codeCheckCompletionPolicy(definition);
      addAction({ kind: 'node-prompt', nodeId: node.id, designId: ledger.designId, mode: policy.requiresResult ? 'complete-code-check-with-result' : 'complete-code-check', executionMode: policy.executionMode });
    }
    else if (definition.transitions?.some((t:PlainObject)=>Object.hasOwn(t.when,'result.status'))) {
      addAction({ kind: 'node-prompt', nodeId: node.id, mode: 'complete-with-result' });
    }
    else addAction({ kind: 'node-prompt', nodeId: node.id, designId: ledger.designId, mode: 'complete-stage' });
  }
  for (const node of active.filter(item => item.status === 'ready' && item.type === 'action')) addAction({ kind: 'node-prompt', nodeId: node.id, designId: ledger.designId, mode: 'guide-sync' });
  for (const task of ledger.tasks.filter(item => item.status === 'rework_requested' && item.dependsOn.every(id=>ledger.tasks.some(t=>t.id===id && t.status==='reviewed')))) addAction({ kind: 'rework-task', taskId: task.id });
  for (const task of ledger.tasks.filter(item => item.status === 'completed')) addAction({ kind: 'review-task', taskId: task.id });
  for (const node of active.filter(item => item.type === 'code-check' && item.status === 'running' && item.report))
    addAction({ kind: 'review-code-check-report', nodeId: node.id });
  for (const request of pendingRequests) addAction({ kind: 'apply-request', requestId: request.id, nodeId: request.nodeId });
  return { nodes: ordered, flowStatus, nextActions, mergedGroup: pendingGroup };
}
