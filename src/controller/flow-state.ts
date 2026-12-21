import { activeNode } from '../nodes/conditions.js';
import type { FlowDefinition, PlainObject } from '../project/config/index.js';
import type { FlowNode, Ledger, NodeStatus, Task } from '../storage/ledger/types.js';
import { missingNodeInputs } from '../nodes/user-inputs.js';

export interface NodeView {
  id: string;
  name: string;
  type: string;
  executionMode?: 'inline' | 'subagent';
  parallel?: boolean;
  executionGroup?: string;
  status: NodeStatus;
  dependsOn: string[];
  tasks: Task[];
  waitingOn: string;
  hint: string;
}

export interface FlowView {
  nodes: NodeView[];
  flowStatus: 'running' | 'waiting_confirmation' | 'blocked' | 'failed' | 'completed';
  nextActions: string[];
  /** 轻量路径合并为一组的确认点；组内一次 confirm 全部通过。非合并时为空。 */
  mergedGroup: string[];
}

const REVIEWED_NODE_STATUSES = ['reviewed', 'confirmed'];
const isTaskExecutor = (node: PlainObject): boolean => node.taskExecution === true || (node.taskSplit === true && node.taskTarget === undefined);

/**
 * 按流程与需求级别计算合并评审计划，供 `start` 写入账本。
 * mergedApprovals＝classify.lightweight.mergeApprovals 中真实存在的 approval 节点；
 * mergeWindow＝这些确认点及其祖先节点，窗口内允许把组内确认点延后到同一次评审，
 * 窗口外（例如实现任务）仍必须等确认点 confirmed，因此 HARD-GATE 不因合并而放宽。
 */
export function mergePlan(flow: FlowDefinition, level?: string): { mergedApprovals: string[]; mergeWindow: string[] } {
  if (level !== 'lightweight') return { mergedApprovals: [], mergeWindow: [] };
  const byId = new Map((flow.nodes ?? []).map(node => [node.id, node]));
  const declared = flow.classify?.lightweight?.mergeApprovals ?? [];
  const mergedApprovals = declared.filter((id: string) => ['approval','human'].includes(byId.get(id)?.type ?? ''));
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

export function deriveFlowView(ledger: Ledger, flow: FlowDefinition): FlowView {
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
      status: (node.status ?? 'pending') as NodeStatus,
      dependsOn: definition.dependsOn ?? node.dependsOn ?? [],
      tasks,
      waitingOn: '',
      hint: '',
    });
  }

  const group = ledger.mergedApprovals ?? [];
  const window = new Set(ledger.mergeWindow ?? []);
  const isGroupApproval = (id: string): boolean => group.includes(id) && ['approval','human'].includes(views.get(id)?.type ?? '');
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
    if (['approval','human'].includes(view.type)) continue;
    if (!view.tasks.length && ['failed','blocked'].includes(view.status)) {
      view.hint=ledger.nodes.find(n=>n.id===id)?.result?.reason ?? '请处理阻塞后重新提交输入';
      continue;
    }
    // doc 节点没有任务，完成依据是已确认写入的项目地图；已记录则保留，不被推导重置。
    if (['action','doc'].includes(view.type) && (ledger.nodes.find(item => item.id === id)?.appliedTargets?.length ?? 0) > 0) {
      view.status = 'reviewed';
      view.hint = '项目地图已确认写入';
      continue;
    }
    const recordedNode = ledger.nodes.find(item => item.id === id);
    if (!['approval','human'].includes(view.type) && !isTaskExecutor(definition) && view.tasks.length === 0 && recordedNode?.status === 'completed') {
      view.status = 'completed';
      view.hint = `阶段已完成${recordedNode.completedOutputs?.length ? `；输出 ${recordedNode.completedOutputs.join('、')}` : ''}`;
      continue;
    }
    const aggregate = taskAggregate(view.tasks);
    if (view.tasks.length && aggregate !== 'pending') view.status = aggregate;
    else if (!dependenciesSatisfied(view)) { view.status = 'pending'; view.waitingOn = gatingDeps(view).filter(dep => !dependencyComplete(dep)).map(dep => views.get(dep)?.name ?? dep).join('、'); view.hint = `依赖 ${view.waitingOn}`; }
    else {
      view.status = 'ready';
      if (view.type === 'check') view.hint = '按节点声明的 commands 在项目内执行检查，并把结果写入 evidence 文件';
      else if (['action','doc'].includes(view.type)) view.hint = '整理项目指南变更，经 lm-spec guide preview / apply 确认后落库';
      else if (definition.taskExecution === true && view.tasks.length === 0) view.hint = '等待任务拆分节点登记归属此节点的编码 task';
      else if (['agent', 'subagent', 'check'].includes(view.type) && !isTaskExecutor(definition)) {
        const execution = (definition.execution ?? {}) as PlainObject;
        const parallelGroup = execution.parallel === true ? execution.group : undefined;
        const parallelPeers = parallelGroup
          ? [...definitions.values()].filter(item => (item.execution as PlainObject | undefined)?.group === parallelGroup && item.id !== view.id).map(item => item.name ?? item.id)
          : [];
        const modeLabel = execution.mode === 'subagent' ? '子代理阶段' : '执行阶段';
        view.hint = `${modeLabel}并写入 outputs，完成后运行 lm-spec node complete ${view.id}${parallelPeers.length ? `；并行组 ${parallelGroup}（同时执行：${parallelPeers.join('、')}）` : ''}`;
      }
      else if (group.length && window.has(view.id) && view.dependsOn.some(isGroupApproval)) view.hint = '轻量路径：可与合并确认点一起评审';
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
    if (!['approval','human'].includes(view.type)) continue;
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

  let flowStatus: FlowView['flowStatus'] = 'running';
  if (waiting.length) flowStatus = 'waiting_confirmation';
  if (blocked.length) flowStatus = blocked.some(node => node.status === 'failed') ? 'failed' : 'blocked';
  if (!waiting.length && !blocked.length && !active.length && finished.length === ordered.length) flowStatus = 'completed';

  const nextActions: string[] = [];
  // 合并组一次性给出一个确认动作，避免用户被同一批内容反复追问。
  const pendingGroup = group.filter(id => views.get(id)?.status === 'waiting');
  const handled = new Set(pendingGroup.length > 1 ? pendingGroup : []);
  if (pendingGroup.length > 1) {
    for (const id of pendingGroup) nextActions.push(`先运行 lm-spec node prompt ${id} --design ${ledger.designId}，将输出原文发到聊天窗`);
    nextActions.push(`lm-spec task confirm ${pendingGroup.join(',')} --note "一次性评审需求、方案与计划"`);
  }
  for (const node of waiting) {
    if (handled.has(node.id)) continue;
    if (node.type==='human') {
      nextActions.push('lm-spec node prompt '+node.id+'，按交互提交 lm-spec node input '+node.id+' --answers-json <JSON>');
      continue;
    }
    nextActions.push(`先运行 lm-spec node prompt ${node.id} --design ${ledger.designId}，将输出原文发到聊天窗；再运行 lm-spec task confirm ${node.id} --note "结论"`);
  }
  for (const node of blocked) nextActions.push(!node.tasks.length ? node.hint+'；处理后运行 lm-spec node input '+node.id+' --answers-json "{}" 恢复' : `先处理 ${node.name} 的阻塞原因，再 lm-spec task list --status blocked`);
  for (const node of active.filter(item => item.status === 'ready' && ['agent', 'subagent'].includes(item.type))) {
    const definition = definitions.get(node.id) ?? {};
    const effective=activeNode({ ...ledger.nodes.find(n=>n.id===node.id), ...definition } as FlowNode,ledger);
    if (effective.protocol===2 && (missingNodeInputs(effective).length || effective.missingResources?.length)) {
      nextActions.push('lm-spec node prompt '+node.id+' --design '+ledger.designId+'，先收集输入或补齐必要资源，再执行节点');
      continue;
    }
    if (definition.taskSplit === true) nextActions.push(`先运行 lm-spec node prompt ${node.id} --design ${ledger.designId}，将输出原文发到聊天窗；再按计划运行 lm-spec task add ${node.id} --title "..."${typeof definition.taskTarget === 'string' ? `（任务归属 ${definition.taskTarget}）` : ''}`);
    else if (definition.taskExecution === true && !node.tasks.length) nextActions.push(`等待任务拆分节点登记 ${node.id} 的编码 task`);
    else if (definition.taskExecution === true) {
      const recorded = ledger.nodes.find(item => item.id === node.id);
      const missing = missingNodeInputs(activeNode({ ...recorded, ...definition } as FlowNode,ledger));
      if (missing.length) nextActions.push(`先运行 lm-spec node prompt ${node.id} --design ${ledger.designId}，收集必填输入（${missing.join('、')}）；再派发所属任务`);
      else for (const task of node.tasks.filter(item => item.status === 'pending')) nextActions.push(`lm-spec task dispatch ${task.id}`);
    }
    else if (definition.transitions?.some((t:PlainObject)=>Object.hasOwn(t.when,'result.status'))) {
      nextActions.push('先运行 lm-spec node prompt '+node.id+'，更新证据后运行 lm-spec node complete '+node.id+' --result-json <JSON>');
    }
    else nextActions.push(`先运行 lm-spec node prompt ${node.id} --design ${ledger.designId}，将输出原文发到聊天窗；再执行阶段 ${node.id}，写入 outputs 后运行 lm-spec node complete ${node.id}`);
  }
  for (const node of active.filter(item => item.status === 'ready' && item.type === 'check' && !isTaskExecutor(definitions.get(item.id) ?? {}))) nextActions.push(`先运行 lm-spec node prompt ${node.id} --design ${ledger.designId}，将输出原文发到聊天窗；再执行检查并写入 outputs，然后运行 lm-spec node complete ${node.id}`);
  for (const node of active.filter(item => item.status === 'ready' && ['action','doc'].includes(item.type))) nextActions.push(`先运行 lm-spec node prompt ${node.id} --design ${ledger.designId}，将输出原文发到聊天窗；再按节点声明执行 guide preview / apply`);
  for (const task of ledger.tasks.filter(item => item.status === 'rework_requested' && item.dependsOn.every(id=>ledger.tasks.some(t=>t.id===id && t.status==='reviewed')))) nextActions.push(`lm-spec task rework ${task.id}`);
  for (const task of ledger.tasks.filter(item => item.status === 'completed')) nextActions.push(`lm-spec task review ${task.id} --pass --note "..."`);
  return { nodes: ordered, flowStatus, nextActions, mergedGroup: pendingGroup };
}
