import type { FlowNode, FlowSubmission, Ledger, NodeResult } from '../storage/ledger/types.ts';
import { matches } from '../nodes/shared/conditions.ts';
import { taskReworkCount } from '../tasks/state.js';
import { appendTaskRework } from '../tasks/record-rework.js';

export function confirmHuman(ledger: Ledger, node: FlowNode, approved: boolean) {
  if (node.bugApproval) {
    const pending = ledger.bugs?.filter((b) => b.status === 'pending_confirmation') ?? [];
    if (!pending.length) throw Error('没有待确认的 Bug');
    for (const b of pending) b.status = approved ? 'confirmed' : 'rejected';
  }
  node.status = approved ? 'confirmed' : 'rejected';
  node.decidedAt = new Date().toISOString();
  node.decidedBy = 'main';
  node.decisionNote = String(node.inputAnswers?.decision ?? (approved ? '确认' : '拒绝'));
}

function descendants(ledger: Ledger, roots: string[]) {
  const ids = new Set(roots);
  let size;
  do {
    size = ids.size;
    for (const n of ledger.nodes) if (n.dependsOn?.some((id) => ids.has(id))) ids.add(n.id);
  } while (size !== ids.size);
  return ledger.nodes.filter((n) => ids.has(n.id));
}

function reopen(node: FlowNode, reason: string) {
  if (node.status !== 'pending') {
    const snapshot: Partial<FlowNode> = { status: node.status };
    for (const key of [
      'result',
      'evidenceHashes',
      'inputAnswers',
      'inputAnswersAt',
      'completedOutputs',
      'completedAt',
      'appliedTargets',
      'decisionNote',
      'decidedBy',
      'decidedAt',
      'retryReason',
      'report',
      'runId',
    ] as const) {
      if (node[key] !== undefined) Object.assign(snapshot, { [key]: node[key] });
      delete node[key];
    }
    (node.history ??= []).push(snapshot);
  }
  node.status = 'pending';
  node.retryReason = reason;
}

/** Reopen an execution node and its downstream gate when a user task is appended later. */
export function reopenTaskBranch(ledger: Ledger, nodeId: string, reason: string): void {
  const affected = descendants(ledger, [nodeId]);
  const ids = new Set(affected.map(node => node.id));
  const downstreamTasks = ledger.tasks.filter(task => task.nodeId !== nodeId && ids.has(task.nodeId) && task.status !== 'pending');
  if (downstreamTasks.length) {
    throw Error(`下游节点已有非 pending task，不能自动回退：${downstreamTasks.map(task => task.id).join('、')}`);
  }
  for (const node of affected) {
    const selectedExecution = node.id === nodeId ? node.inputAnswers : undefined;
    reopen(node, reason);
    if (selectedExecution) node.inputAnswers = selectedExecution;
  }
}

export async function transition(
  ledger: Ledger,
  node: FlowNode,
  submission: FlowSubmission | undefined,
  root: string,
  result?: NodeResult
) {
  const answers = node.inputAnswers ?? {};
  const rules = node.transitions ?? [];
  if (
    result !== undefined &&
    (!result ||
      !['passed', 'partial', 'failed', 'blocked'].includes(result.status) ||
      (result.reason !== undefined && typeof result.reason !== 'string'))
  )
    throw Error('result.status 或 reason 无效');
  if (rules.some((t) => Object.keys(t.when).some((k) => k.startsWith('result.'))) && !result)
    throw Error('请用 --result-json 提交明确的验证结论');
  const matched = rules.filter((t) => matches(t.when, node, ledger, answers, result));
  if (rules.length && matched.length !== 1) throw Error('必须且只能命中一条 transitions 规则');
  const rule = matched[0];
  const action = rule?.action ?? (result && result.status !== 'passed' ? 'pause' : 'complete');
  const reason = result?.reason ?? answers.reason;
  if (result && result.status !== 'passed' && (typeof reason !== 'string' || !reason.trim()))
    throw Error('请提供结果原因 reason');
  if (result) node.result = result;
  if (action === 'complete') {
    if (result && !['passed', 'partial'].includes(result.status)) throw Error('未通过不能解锁下游');
    if (result?.status === 'partial') {
      const next = ledger.nodes.filter((n) => n.dependsOn?.includes(node.id));
      if (!next.length || next.some((n) => n.type !== 'human')) throw Error('部分通过必须交用户确认');
    }
    if (node.type === 'human') confirmHuman(ledger, node, answers.confirmed !== false);
    else {
      node.status = 'completed';
      node.completedAt = new Date().toISOString();
    }
    return;
  }
  if (action === 'pause') {
    node.status = result?.status === 'failed' ? 'failed' : 'blocked';
    return;
  }
  if (typeof reason !== 'string' || !reason.trim()) throw Error('补充验证或返工须填写 reason');
  if (action === 'retry') {
    const affected = descendants(ledger, [rule.target!]);
    if (
      !affected.some((n) => n.id === node.id) ||
      affected.some((n) => ledger.tasks.some((t) => t.nodeId === n.id))
    )
      throw Error('补充验证不能重置编码任务');
    for (const n of affected) reopen(n, reason);
    return;
  }
  const targetNodeId = rule?.target;
  if (targetNodeId) {
    const target = ledger.nodes.find((item) => item.id === targetNodeId);
    if (!target || (target.taskExecution !== true && !(target.taskSplit === true && target.taskTarget === undefined)))
      throw Error(`返工目标必须是编码 task 执行节点：${targetNodeId}`);
    if (!descendants(ledger, [target.id]).includes(node)) throw Error(`返工目标 ${target.id} 不是当前节点的上游`);
  }
  const ids = result?.tasks ?? answers.tasks;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length)
    throw Error('请选择返工任务 tasks，不能重复');
  const tasks = ids.map((id) => {
    const task = ledger.tasks.find((t) => t.id === id);
    if (!task || task.status !== 'reviewed' || !task.task)
      throw Error('仅可返工已审查的任务：' + id);
    if (targetNodeId && task.nodeId !== targetNodeId) throw Error(`任务 ${id} 不属于返工节点 ${targetNodeId}`);
    if (!descendants(ledger, [task.nodeId]).includes(node)) throw Error('返工任务不属于当前上游');
    return task;
  });
  const dependents = ledger.tasks.filter(
    (t) => !ids.includes(t.id) && t.status !== 'pending' && t.dependsOn.some((id) => ids.includes(id))
  );
  if (dependents.length)
    throw Error('请同时核实并选择受影响的依赖任务：' + dependents.map((t) => t.id).join('、'));
  const owners = new Set(tasks.map((t) => t.nodeId));
  const affected = descendants(ledger, [...owners]);
  if (targetNodeId && !owners.has(targetNodeId)) throw Error(`返工目标 ${targetNodeId} 没有被选中的 reviewed task`);
  if (
    affected.some((n) => !owners.has(n.id) && ledger.tasks.some((t) => t.nodeId === n.id && !ids.includes(t.id)))
  )
    throw Error('请先核实下游编码节点');
  for (const task of tasks) {
    const sequence = taskReworkCount(task) + 1;
    const id = `rework-${sequence}`;
    await appendTaskRework(root, task, id, sequence,
      `- 来源：${node.id} 的验收\n- 原因：${reason}\n\n#### 修改范围与验收\n遵循原任务的已确认范围和验收标准；完成后重新提交并由主 Agent 审查。`);
    task.reworks ??= [];
    task.reworks.push({ id, status: 'requested' });
    task.currentRework = id;
    task.status = 'rework_requested';
  }
  for (const n of affected) {
    const executionAnswers = owners.has(n.id) ? n.inputAnswers : undefined;
    reopen(n, reason);
    if (executionAnswers) n.inputAnswers = executionAnswers;
    if (owners.has(n.id)) n.status = 'running';
  }
}
