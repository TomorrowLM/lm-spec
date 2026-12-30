import { reopenTaskBranch, transition } from './transitions.js';
import { activeNode, collectAnswers, requireResources } from '../nodes/shared/conditions.ts';
import { missingNodeInputs } from '../nodes/shared/inputs.ts';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { TaskStatus, NodeStatus, FlowNode, Verdict, SessionRef, TaskInput, Iteration, Task, Ledger, Operation, NodeResult } from '../storage/ledger/types.ts';
import { currentRun, taskAttempt, taskReworkCount, taskSession } from '../tasks/state.js';
import { assertNodeInputsComplete, validateNodeAnswers } from '../nodes/shared/inputs.ts';
import { appendTaskRework } from '../tasks/record-rework.js';
import { ACTION_IDS } from '../actions/registry.js';
export { currentRun, taskAttempt, taskReworkCount, taskSession } from '../tasks/state.js';

/** 中控推导状态的推进顺序：同步只允许前进，不允许回退。 */
const NODE_RANK: NodeStatus[] = ['pending', 'ready', 'waiting', 'running', 'blocked', 'failed', 'completed', 'reviewed'];
/** 人工结论为终态，只有 confirm 能写入；中控同步遇到这些状态一律跳过。 */
const HUMAN_NODE_STATUSES: NodeStatus[] = ['confirmed', 'rejected'];

export function createLedger(designId: string, flow: string, nodes: FlowNode[], level?: string, merge?: { mergedApprovals?: string[]; mergeWindow?: string[]; title?: string }): Ledger {
  if (!designId?.trim() || !flow?.trim() || !Array.isArray(nodes)) throw new Error('缺少 designId、flow 或 nodes');
  const ids = new Set(nodes.map(node => node.id));
  if (ids.size !== nodes.length || nodes.some(node => !node.id || !node.type || node.dependsOn?.some(id => !ids.has(id)))) throw new Error('节点 ID 或依赖关系无效');
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error('节点依赖存在环');
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dependency of nodes.find(node => node.id === id)?.dependsOn ?? []) visit(dependency);
    visiting.delete(id); visited.add(id);
  }
  for (const node of nodes) visit(node.id);
  const mergedApprovals = merge?.mergedApprovals?.filter(id => nodes.some(node => node.id === id)) ?? [];
  const mergeWindow = merge?.mergeWindow?.filter(id => nodes.some(node => node.id === id)) ?? [];
  if (mergedApprovals.length && !mergedApprovals.every(id => nodes.find(node => node.id === id)?.type === 'human')) throw new Error('mergedApprovals 只能包含 human 节点');
  return {
    schemaVersion: 2, revision: 0, designId, flow,
    ...(merge?.title ? { title: merge.title } : {}),
    ...(level ? { level } : {}),
    ...(mergedApprovals.length ? { mergedApprovals, mergeWindow } : {}),
    nodes: nodes.map(node => ({ ...node, status: node.status ?? 'pending' })), bugs: [], tasks: [],
  };
}

function assertInside(root: string, candidate: string): string {
  const absolute = resolve(root, candidate);
  const rel = relative(resolve(root), absolute);
  if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) throw new Error('路径超出工作区范围');
  return absolute;
}

async function readWorkspaceFile(root: string, candidate: string): Promise<string> {
  const absolute = assertInside(root, candidate);
  const realRoot = await realpath(resolve(root));
  const realFile = await realpath(absolute);
  assertInside(realRoot, realFile);
  return readFile(realFile, 'utf8');
}

function taskFor(ledger: Ledger, taskId: string): Task {
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  return task;
}

function blockRun(task: Task, reason: string): void {
  task.status = 'blocked'; task.diagnostic = reason;
  delete task.activity;
  const run = currentRun(task);
  if (run?.id && ['starting', 'running'].includes(run.status)) {
    run.status = 'blocked'; run.completedAt = new Date().toISOString();
    delete run.activity;
  }
}

function assertString(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required`);
}

export async function applyOperation(input: Ledger, operation: Operation, workspaceRoot: string): Promise<Ledger> {
  const ledger = structuredClone(input);
  if (operation.type === 'status') return ledger;
  const revision = 'submission' in operation ? operation.submission?.revision : operation.type==='syncNodes' ? operation.revision : undefined;
  if (revision !== undefined && revision !== ledger.revision) throw Error('账本已更新，请重新查询后提交');
  if (operation.type === 'addBug') {
    const bug = operation.bug;
    assertString(bug.id, 'bug.id'); assertString(bug.sourceId, 'bug.sourceId'); assertString(bug.title, 'bug.title'); assertString(bug.file, 'bug.file');
    if (!/^bug-[A-Za-z0-9_-]+$/.test(bug.id)) throw new Error('Bug ID 格式无效，应为 bug-0001');
    if (bug.source !== 'yunxiao') throw new Error('Bug 来源目前只支持 yunxiao');
    if ((ledger.bugs ?? []).some(item => item.id === bug.id)) throw new Error(`Bug ID 重复：${bug.id}`);
    if ((ledger.bugs ?? []).some(item => item.source === bug.source && item.sourceId === bug.sourceId)) throw new Error(`云效工作项已登记：${bug.sourceId}`);
    assertInside(workspaceRoot, bug.file);
    ledger.bugs ??= [];
    ledger.bugs.push({ ...bug, status: 'pending_confirmation', taskIds: [], createdAt: new Date().toISOString() });
  } else if (operation.type === 'addTask') {
    const task = operation.task;
    assertString(task.id, 'task.id'); assertString(task.nodeId, 'task.nodeId'); assertString(task.title, 'task.title');
    if (task.sourceRouteId !== undefined && !/^[A-Za-z][A-Za-z0-9_-]*$/.test(task.sourceRouteId)) throw new Error('task.sourceRouteId 无效');
    if (!task.execution) assertString(task.executor, 'task.executor'); assertString(task.resultFile, 'task.resultFile');
    if (!/^[A-Za-z0-9_-]+$/.test(task.id)) throw new Error('任务 ID 只能使用字母、数字、下划线和短横线');
    if (ledger.tasks.some(item => item.id === task.id)) throw new Error(`任务 ID 重复：${task.id}`);
    if (task.origin) {
      assertString(task.origin.requestId, 'task.origin.requestId');
      assertString(task.origin.designFile, 'task.origin.designFile');
      if (!['user-rework', 'user-addition', 'scope-change'].includes(task.origin.kind)) throw new Error('task.origin.kind 无效');
      if (ledger.tasks.some(item => item.origin?.requestId === task.origin!.requestId)) throw new Error(`请求已登记任务：${task.origin.requestId}`);
      assertInside(workspaceRoot, task.origin.designFile);
      const source = task.origin.reportedFrom;
      if (!source || !['main', 'subagent'].includes(source.kind)) throw new Error('task.origin.reportedFrom 无效');
      if (source.kind === 'subagent') {
        const sourceTask = ledger.tasks.find(item => item.id === source.taskId);
        if (!source.taskId || !source.runId || !sourceTask?.runtimes?.some(run => run.id === source.runId)) throw new Error('子代理来源 taskId / runId 与账本不匹配');
      }
    }
    const ownerNode = ledger.nodes.find(node => node.id === task.nodeId);
    if (ledger.nodes.length && !ownerNode) throw new Error(`节点不存在：${task.nodeId}`);
    if (ownerNode && ownerNode.taskExecution !== true && !(ownerNode.taskSplit === true && ownerNode.taskTarget === undefined)) throw new Error(`节点 ${task.nodeId} 未声明 taskExecution: true；task 仅用于编码实现节点`);
    if (!Array.isArray(task.dependsOn) || task.dependsOn.some(id => !ledger.tasks.some(item => item.id === id))) throw new Error('任务依赖的前置任务不存在');
    if (task.maxAttempts !== undefined && (!Number.isInteger(task.maxAttempts) || task.maxAttempts < 1)) throw new Error('maxAttempts 必须是正整数');
    assertInside(workspaceRoot, task.resultFile);
    if (task.task) assertInside(workspaceRoot, task.task);
    for (const scope of task.writeScope ?? []) {
      if (/[*?{}]/.test(scope)) throw new Error('修改范围只支持明确的文件或目录');
      if (isAbsolute(scope)) await realpath(scope); else assertInside(workspaceRoot, scope);
    }
    if (task.execution && (!['inline', 'subagent'].includes(task.execution.mode) || !task.execution.agent)) throw new Error('任务执行方式无效');
    if (task.origin) reopenTaskBranch(ledger, task.nodeId, `登记用户请求任务 ${task.id}`);
    const bugIds = operation.bugIds ?? [];
    if (!Array.isArray(bugIds) || new Set(bugIds).size !== bugIds.length) throw new Error('Bug ID 关联列表无效或存在重复');
    const relatedBugs = bugIds.map(id => {
      const bug = ledger.bugs?.find(item => item.id === id);
      if (!bug) throw new Error(`Bug 不存在：${id}`);
      if (bug.status !== 'confirmed') throw new Error(`Bug ${id} 尚未确认，不能登记修复任务`);
      return bug;
    });
    const inputTask = { ...task }; if (inputTask.execution) { delete inputTask.executor; delete inputTask.maxAttempts; }
    ledger.tasks.push({ ...inputTask, status: 'pending', ...(task.execution ? { attempt: undefined as unknown as number, reworks: [], runtimes: [] } : { attempt: 1, reworkCount: 0, iterations: [{ attempt: 1, resultFile: task.resultFile }] }) });
    for (const bug of relatedBugs) bug.taskIds.push(task.id);
  } else if (operation.type === 'resetTasks') {
    assertString(operation.note, 'reset note');
    if (!Array.isArray(operation.taskIds) || !operation.taskIds.length) throw new Error('至少指定一个 task ID');
    if (new Set(operation.taskIds).size !== operation.taskIds.length) throw new Error('task ID 不能重复');
    const targets = operation.taskIds.map(id => taskFor(ledger, id));
    const invalid = targets.find(task => !['pending', 'running', 'blocked'].includes(task.status));
    if (invalid) throw new Error(`任务 ${invalid.id} 当前为 ${invalid.status}；只允许重置 pending、running 或 blocked 任务`);
    const resetAt = new Date().toISOString();
    for (const task of targets) {
      const previousRun = currentRun(task);
      task.resetHistory ??= [];
      task.resetHistory.push({ from: task.status as TaskStatus, to: 'pending', resetAt, note: operation.note.trim(), ...(previousRun?.id ? { previousRunId: previousRun.id } : {}), ...(task.diagnostic ? { previousDiagnostic: task.diagnostic } : {}) });
      task.status = 'pending';
      delete task.diagnostic;
      delete task.dispatch;
    }
  } else if (operation.type === 'configureTasks') {
    assertString(operation.note, 'execution config note');
    if (!Array.isArray(operation.tasks) || operation.tasks.length < 2) throw new Error('并行配置至少需要指定两个任务');
    const ids = operation.tasks.map(item => item.taskId);
    if (new Set(ids).size !== ids.length) throw new Error('task ID 不能重复');
    const targets = operation.tasks.map(item => taskFor(ledger, item.taskId));
    if (targets.some(task => task.status !== 'pending')) throw new Error('只能配置 pending 任务的执行方式');
    const scopes = new Map<string, string[]>();
    for (const item of operation.tasks) {
      if (!['inline', 'subagent'].includes(item.mode) || typeof item.parallel !== 'boolean') throw new Error(`任务 ${item.taskId} 执行配置无效`);
      if (!item.writeScope?.length) throw new Error(`任务 ${item.taskId} 必须声明修改范围`);
      const canonical: string[] = [];
      for (const scope of item.writeScope) {
        assertString(scope, 'writeScope');
        if (/[*?{}]/.test(scope)) throw new Error('修改范围只支持明确的文件或目录');
        const absolute = isAbsolute(scope) ? scope : assertInside(workspaceRoot, scope);
        canonical.push(await realpath(absolute));
      }
      scopes.set(item.taskId, canonical);
    }
    const conflicts = (a: string, b: string) => {
      const x = resolve(a).replace(/\\/g, '/').replace(/\/+$/, '');
      const y = resolve(b).replace(/\\/g, '/').replace(/\/+$/, '');
      const left = process.platform === 'win32' ? x.toLowerCase() : x;
      const right = process.platform === 'win32' ? y.toLowerCase() : y;
      return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
    };
    for (let i = 0; i < operation.tasks.length; i++) {
      const current = operation.tasks[i];
      for (let j = 0; j < i; j++) {
        const previous = operation.tasks[j];
        if ((current.parallel || previous.parallel) && scopes.get(current.taskId)!.some(a => scopes.get(previous.taskId)!.some(b => conflicts(a, b)))) throw new Error('并行任务修改范围冲突');
      }
    }
    const changedAt = new Date().toISOString();
    for (const item of operation.tasks) {
      const task = taskFor(ledger, item.taskId);
      task.executionHistory ??= [];
      task.executionHistory.push({ changedAt, note: operation.note.trim(), previousExecution: task.execution ? { ...task.execution } : undefined, ...(task.writeScope ? { previousWriteScope: [...task.writeScope] } : {}) });
      task.execution = { ...(task.execution ?? { agent: 'auto' }), mode: item.mode, parallel: item.parallel };
      delete task.execution.source;
      task.writeScope = scopes.get(item.taskId)!;
    }
  } else if (operation.type === 'setNodeInputs') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node) throw new Error(`节点不存在：${operation.nodeId}`);
    if (!['ready', 'waiting', 'blocked', 'failed'].includes(node.status ?? 'pending')) throw new Error(`节点 ${operation.nodeId} 当前为 ${node.status ?? 'pending'}；只有 ready 或 waiting 节点可以记录用户输入`);
    const answers = collectAnswers(node, ledger, operation.answers);
    const active = activeNode(node, ledger, answers);
    validateNodeAnswers(active, answers, false);
    if (['blocked', 'failed'].includes(node.status!)) {
      node.history ??= [];
      node.history.push({ status: node.status, result: node.result, inputAnswers: node.inputAnswers });
      delete node.result;
      node.status = node.type === 'human' ? 'waiting' : 'ready';
    }
    node.inputAnswers = answers;
    node.inputAnswersAt = new Date().toISOString();
    if (node.type === 'human' && !missingNodeInputs(active).length) {
      requireResources(active);
      await transition(ledger, node, operation.submission, workspaceRoot);
    }
  } else if (operation.type === 'startNode') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node || node.type !== 'code-check') throw new Error(`子代理检查节点不存在：${operation.nodeId}`);
    if (node.execution?.mode !== 'subagent') throw new Error(`节点 ${operation.nodeId} 不是 execution.mode=subagent 的 code-check 节点`);
    if (!operation.runId?.trim()) throw new Error('code-check start 缺少 runId');
    if (node.status !== 'ready') throw new Error(`节点 ${operation.nodeId} 当前为 ${node.status ?? 'pending'}，只有 ready 节点可以 start`);
    if (node.taskExecution === true || (node.taskSplit === true && node.taskTarget === undefined) || ledger.tasks.some(task => task.nodeId === operation.nodeId))
      throw new Error(`节点 ${operation.nodeId} 已由编码 task 管理，不能作为独立 code-check 子代理启动`);
    assertNodeInputsComplete(ledger, operation.nodeId);
    node.status = 'running';
    node.runId = operation.runId;
    delete node.report;
  } else if (operation.type === 'abortNode') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node || node.type !== 'code-check' || node.execution?.mode !== 'subagent') throw new Error(`节点 ${operation.nodeId} 不是子代理 code-check 节点`);
    if (node.status !== 'running') throw new Error(`节点 ${operation.nodeId} 当前为 ${node.status ?? 'pending'}，只有 running 节点可以 abort`);
    if (!operation.runId?.trim() || operation.runId !== node.runId) throw new Error('node abort 的 runId 与当前 code-check 执行不一致');
    if (operation.sessionStopped !== true) throw new Error('node abort 需要确认子代理会话已经停止');
    if (!operation.reason.trim()) throw new Error('node abort 需要提供中断原因');
    if (node.report) throw new Error('子代理报告已经写入；请由主会话核对并 complete，不要 abort');
    node.history ??= [];
    node.history.push({ status: node.status, runId: node.runId, report: node.report });
    delete node.runId;
    delete node.report;
    node.status = 'blocked';
    node.result = { status: 'blocked', reason: operation.reason.trim() };
  } else if (operation.type === 'reportNode') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node || node.type !== 'code-check') throw new Error(`子代理检查节点不存在：${operation.nodeId}`);
    if (node.status !== 'running') throw new Error(`节点 ${operation.nodeId} 当前为 ${node.status ?? 'pending'}，只有 running 的 code-check 节点可以 report`);
    if (!operation.runId?.trim() || operation.runId !== node.runId) throw new Error('node report 的 runId 与当前 code-check 执行不一致');
    if (!operation.result || !['passed', 'partial', 'failed', 'blocked'].includes(operation.result.status)) throw new Error('result.status 无效');
    if (operation.result.reason !== undefined && typeof operation.result.reason !== 'string') throw new Error('result.reason 无效');
    if (operation.result.status !== 'passed' && !operation.result.reason?.trim()) throw new Error('未通过的 code-check report 必须提供 reason');
    if (operation.result.tasks !== undefined && (!Array.isArray(operation.result.tasks) || operation.result.tasks.some(taskId => typeof taskId !== 'string' || !taskId.trim()) || new Set(operation.result.tasks).size !== operation.result.tasks.length))
      throw new Error('result.tasks 无效，须为不重复的 task ID 列表');
    node.report = { runId: operation.runId, result: operation.result, reportedAt: new Date().toISOString() };
  } else if (operation.type === 'completeNode') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node) throw new Error(`节点不存在：${operation.nodeId}`);
    if (!['agent', 'code-check'].includes(node.type)) throw new Error(`节点 ${operation.nodeId} 类型为 ${node.type}，不能通过 node complete 完成`);
    if (node.taskExecution === true || (node.taskSplit === true && node.taskTarget === undefined)) throw new Error(`节点 ${operation.nodeId} 是编码 task 节点；完成状态由所属 task 的 review 推导`);
    if (!['ready', 'running'].includes(node.status ?? 'pending')) throw new Error(`节点 ${operation.nodeId} 当前为 ${node.status ?? 'pending'}，只有 ready 或 running 阶段可以 complete`);
    if (node.type === 'code-check' && node.execution?.mode === 'subagent' && node.status !== 'running') throw new Error(`子代理 code-check 节点 ${operation.nodeId} 必须先运行 node start，再由主会话 complete`);
    if (node.status === 'running' && (!operation.runId?.trim() || operation.runId !== node.runId)) throw new Error('node complete 的 runId 与当前 code-check 执行不一致');
    assertNodeInputsComplete(ledger, operation.nodeId);
    if (ledger.tasks.some(task => task.nodeId === operation.nodeId)) throw new Error(`节点 ${operation.nodeId} 已有关联 task，不能通过 node complete 绕过 task 审查`);
    if (!Array.isArray(operation.outputs)) throw new Error(`节点 ${operation.nodeId} 的 outputs 格式无效`);
    const outputs = [...new Set(operation.outputs)];
    const evidenceHashes:Record<string,string>={};
    for (const output of outputs) {
      assertString(output, 'output');
      const content = await readWorkspaceFile(workspaceRoot, output);
      if (node.transitions?.some(rule=>Object.hasOwn(rule.when,'result.status'))) {
        evidenceHashes[output]=createHash('sha256').update(content).digest('hex');
        if (node.history?.at(-1)?.evidenceHashes?.[output]===evidenceHashes[output]) throw Error('请更新本轮证据，不能复用上一轮文件：'+output);
      }
      if (!content.trim()) throw new Error(`节点 ${operation.nodeId} 的输出文件为空：${output}`);
    }
    if (node.taskTarget && !ledger.tasks.some(t => t.nodeId === node.taskTarget)) throw Error('请先登记编码任务');
    node.completedOutputs = outputs;
    if (Object.keys(evidenceHashes).length) node.evidenceHashes=evidenceHashes;
    await transition(ledger, node, operation.submission, workspaceRoot, operation.result ?? node.report?.result);
    delete node.report;
    delete node.runId;
  } else if (operation.type === 'confirm') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node || node.type !== 'human') throw new Error('确认节点不存在');
    if (node.status !== 'waiting') throw new Error(`确认节点 ${operation.nodeId} 当前为 ${node.status}，尚未进入待确认状态`);
    if (node.transitions?.length || node.userInputs?.length !== 1 || node.userInputs[0].id !== 'confirmed' || node.userInputs[0].type !== 'confirm') throw Error('该确认需要使用 node input 提交具体决定');
    node.inputAnswers = { confirmed: operation.approved };
    node.inputAnswersAt = new Date().toISOString();
    assertNodeInputsComplete(ledger, operation.nodeId);
    if (node.bugApproval === true) {
      const pendingBugs = ledger.bugs?.filter(bug => bug.status === 'pending_confirmation') ?? [];
      if (!pendingBugs.length) throw new Error(`确认节点 ${operation.nodeId} 没有待确认的 Bug`);
      for (const bug of pendingBugs) bug.status = operation.approved ? 'confirmed' : 'rejected';
    }
    node.status = operation.approved ? 'confirmed' : 'rejected';
    if (typeof operation.note === 'string' && operation.note.trim()) node.decisionNote = operation.note.trim();
    node.decidedBy = (typeof operation.actor === 'string' && operation.actor.trim()) ? operation.actor.trim() : 'main';
    node.decidedAt = new Date().toISOString();
  } else if (operation.type === 'docApplied') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node) throw new Error(`节点不存在：${operation.nodeId}`);
    if (node.status !== 'ready') throw Error('地图同步节点尚未就绪');
    if (node.type !== 'action' || node.action !== ACTION_IDS.guideSync) throw new Error(`节点 ${operation.nodeId} 不是 ${ACTION_IDS.guideSync} action，不能用项目地图写入推进`);
    if (!Array.isArray(operation.targets) || !operation.targets.length) throw new Error('项目地图写入记录为空，不能判定节点完成');
    // 只有真正落库的文件才作为完成依据；未确认写入不得推进。
    for (const target of operation.targets) assertInside(workspaceRoot, target);
    node.appliedTargets = [...new Set([...(node.appliedTargets ?? []), ...operation.targets])];
    node.status = 'reviewed';
  } else if (operation.type === 'syncNodes') {
    for (const binding of operation.bindings ?? []) {
      const node=ledger.nodes.find(n=>n.id===binding.id);
      if (!node) throw Error('流程节点版本不一致');
      node.resources=binding.resources;
      node.missingResources=binding.missingResources;
      node.conditionValues=binding.conditionValues;
      node.userInputs=binding.userInputs;
      if (node.inputAnswers) {
        const valid=new Set(node.userInputs?.map(q=>q.id));
        const available=activeNode(node,ledger,{...node.inputAnswers,resources:undefined}).resources?.items ?? [];
        const selected=node.inputAnswers.resources;
        if (Array.isArray(selected) && (!available.length || selected.some(id=>!['none','all'].includes(id) && !available.some(item=>item.type+':'+item.name===id)))) delete node.inputAnswers.resources;
        for (const key of Object.keys(node.inputAnswers)) if (key!=='resources' && !valid.has(key)) delete node.inputAnswers[key];
        node.inputAnswers=collectAnswers(node,ledger,{});
      }
    }
    for (const [id, status] of Object.entries(operation.statuses)) {
      const node = ledger.nodes.find(item => item.id === id);
      if (!node) throw new Error(`节点不存在：${id}`);
      const current = node.status as NodeStatus | undefined;
      if (current && HUMAN_NODE_STATUSES.includes(current)) continue;
      if (!NODE_RANK.includes(status)) throw new Error(`中控不能写回 ${status}，确认结论请用 confirm: ${id}`);
      if (current && NODE_RANK.indexOf(current) > NODE_RANK.indexOf(status)) continue;
      node.status = status;
    }
  } else {
    const task = taskFor(ledger, operation.taskId);
    if (operation.type==='reworkIntent'|| operation.type==='rework') {
      if (task.dependsOn.some(id=>taskFor(ledger,id).status!=='reviewed')) throw Error('返工依赖尚未 reviewed');
      if (ledger.tasks.some(t=>t.status==='running' && t.id!==task.id)) throw Error('当前有任务运行，请等待后再执行返工');
    }
    switch (operation.type) {
      case 'dispatchIntent': {
        if (task.status !== 'pending') throw new Error('只有 pending 任务可以派发');
        if (task.dependsOn.some(id => taskFor(ledger, id).status !== 'reviewed')) throw new Error('前置任务依赖尚未 reviewed');
        if (operation.executionMode !== undefined) {
          if (!task.execution || !['inline', 'subagent'].includes(operation.executionMode)) throw new Error('任务执行方式无效');
          task.execution.mode = operation.executionMode;
          delete task.execution.source;
        }
        if (operation.agent !== undefined) {
          if (typeof operation.agent !== 'string' || !operation.agent.trim() || operation.agent === 'auto') throw new Error('派发 Agent 必须是已解析的具体执行器');
        }
        const running = ledger.tasks.filter(item => item.id !== task.id && item.status === 'running');
        if (task.execution && running.some(item => !task.execution?.parallel || !item.execution?.parallel)) throw new Error('存在运行中的任务；未共同允许并行时必须串行执行');
        if (task.execution && running.length) {
          if (!task.writeScope?.length || running.some(item => !item.writeScope?.length)) throw new Error('并行任务必须声明修改范围');
          const normalized = (v: string) => { const p = resolve(workspaceRoot, v).replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? p.toLowerCase() : p; };
          for (const item of running) for (const a of task.writeScope) for (const b of item.writeScope!) { const x = normalized(a); const y = normalized(b); if (x === y || x.startsWith(y + '/') || y.startsWith(x + '/')) throw new Error('并行任务修改范围冲突'); }
        }
        const node = ledger.nodes.find(item => item.id === task.nodeId);
        assertNodeInputsComplete(ledger, task.nodeId);
        const merged = ledger.mergedApprovals ?? [];
        const inWindow = merged.length > 0 && (ledger.mergeWindow ?? []).includes(task.nodeId);
        // 合并窗口内的节点把组内确认点延后到同一次评审；窗口外仍需 confirmed，HARD-GATE 不放宽。
        const gating = (node?.dependsOn ?? []).filter(id => !(inWindow && merged.includes(id)));
        // 普通阶段通过 node complete 登记为 completed；它们没有 task review，
        // 因此前置阶段完成即可解锁下游 task，task 节点仍要求 reviewed。
        if (gating.some(id => !['completed', 'reviewed', 'confirmed'].includes(ledger.nodes.find(item => item.id === id)?.status ?? 'pending'))) throw new Error('所属节点的前置依赖尚未 completed、reviewed 或 confirmed');
        task.status = 'running';
        if (task.runtimes && task.attempt === undefined) task.runtimes.push({ id: operation.runId ?? `run-${randomUUID()}`, ...(operation.agent ? { agent: operation.agent } : {}), status: 'starting', startedAt: new Date().toISOString() });
        else task.dispatch = 'intent';
        break;
      }
      case 'markRunning':
        if (task.status !== 'running' && task.status !== 'blocked') throw new Error('任务不在 running 或 blocked 状态');
        if (task.status === 'blocked' && task.reworks?.find(item => item.id === task.currentRework)?.status === 'requested') throw new Error('返工尚未启动，不能通过 resume 绕过返工限制');
        if (!operation.sessionRef || typeof operation.sessionRef.kind !== 'string') throw new Error('缺少会话标识');
        const lastRun = currentRun(task);
        // A newly reserved rework runtime intentionally has no sessionRef yet;
        // it must be allowed to record a new host session after the parent has
        // confirmed the previous session stopped. Keep exact-session checks
        // when the current starting runtime already carries a handshake ref.
        const expectedSession = lastRun?.status === 'starting' && operation.runId === lastRun.id
          ? lastRun.sessionRef : taskSession(task);
        if (expectedSession && JSON.stringify(expectedSession) !== JSON.stringify(operation.sessionRef)) throw new Error('会话标识与账本记录不一致，无法确认是原会话');
        task.status = 'running'; if (!task.runtimes) task.sessionRef = operation.sessionRef; if (task.attempt !== undefined) task.dispatch = 'started'; delete task.diagnostic;
        if (task.execution && operation.sessionRef.kind === 'manual') task.execution.mode = 'inline';
        if (task.runtimes) {
          const kind = operation.sessionRef.kind;
          const agent = kind === 'dsh-headless' || kind === 'dsh' ? 'dsh'
            : kind === 'copilot-chat' || kind === 'copilot' ? 'copilot'
              : kind === 'codex-exec' || kind === 'codex' ? 'codex' : undefined;
          const last = currentRun(task);
          const sameRunningRun = task.attempt === undefined && last !== undefined && last.id === operation.runId && last.status === 'running';
          if (sameRunningRun) {
            // 重复确认同一会话时保持幂等，不追加重复 runtime。
          } else if (task.attempt === undefined && last?.status === 'starting') {
            if (operation.runId && operation.runId !== last.id) throw new Error('运行 ID 与当前启动记录不一致');
            Object.assign(last, { ...(agent ? { agent } : {}), sessionRef: operation.sessionRef, status: 'running' });
          } else task.runtimes.push({ ...(task.attempt === undefined ? { id: operation.runId ?? `run-${randomUUID()}` } : { iteration: task.attempt }), ...(agent ? { agent } : {}), sessionRef: operation.sessionRef, ...(task.currentRework ? { reworkId: task.currentRework } : {}), status: 'running', startedAt: new Date().toISOString() });
        }
        break;
      case 'attachStartingSession': {
        if (task.status !== 'running') throw new Error('任务不在 running 状态，不能记录启动会话');
        assertString(operation.runId, 'runId');
        if (!operation.sessionRef || typeof operation.sessionRef.kind !== 'string') throw new Error('缺少会话标识');
        const run = task.runtimes?.find(item => item.id === operation.runId);
        if (!run || run.status !== 'starting') throw new Error(`运行 ${operation.runId} 不在 starting 状态，不能记录启动会话`);
        if (run.sessionRef && JSON.stringify(run.sessionRef) !== JSON.stringify(operation.sessionRef)) throw new Error('启动会话与账本中已有记录不一致');
        run.sessionRef = operation.sessionRef;
        break;
      }
      case 'checkpoint': {
        assertString(operation.runId, 'runId');
        const run = task.runtimes?.find(item => item.id === operation.runId);
        if (!run) throw new Error(`运行 ID ${operation.runId} 不属于任务 ${task.id}`);
        if (task.status !== 'rework_requested' || !task.currentRework || run.reworkId === task.currentRework) {
          throw new Error(`任务 ${task.id} 当前没有交给运行 ${operation.runId} 的新返工要求`);
        }
        if (!['running', 'starting'].includes(run.status)) throw new Error(`运行 ${operation.runId} 当前为 ${run.status}，不能确认返工检查点`);
        run.status = 'paused_for_rework';
        run.completedAt = new Date().toISOString();
        delete run.activity;
        break;
      }
      case 'requestRework': {
        assertString(operation.requestId, 'requestId');
        if (task.reworks?.some(item => item.requestId === operation.requestId)) break;
        assertString(operation.content, 'rework request content');
        if (!['running', 'completed', 'reviewed'].includes(task.status)) throw new Error(`任务 ${task.id} 当前为 ${task.status}，不能接收返工请求`);
        const active = task.currentRework && task.reworks?.find(item => item.id === task.currentRework);
        if (active && ['requested', 'running'].includes(active.status)) throw new Error(`任务 ${task.id} 已有未处理的返工 ${active.id}`);
        const sequence = taskReworkCount(task) + 1;
        const id = `rework-${sequence}`;
        const source = operation.reportedFrom.kind === 'subagent'
          ? `子代理 task ${operation.reportedFrom.taskId} / run ${operation.reportedFrom.runId}`
          : '主会话';
        const body = `- 来源请求：${operation.requestId}\n- 来源会话：${source}\n- 用户要求：${operation.content.trim()}\n\n#### 修改范围与验收\n保留原任务的已确认范围；逐项落实本次要求，并按原验收标准重新验证。`;
        reopenTaskBranch(ledger, task.nodeId, `任务 ${task.id} 收到用户返工请求 ${operation.requestId}`);
        await appendTaskRework(workspaceRoot, task, id, sequence, body);
        task.reworks ??= [];
        task.reworks.push({ id, requestId: operation.requestId, status: 'requested' });
        task.currentRework = id;
        task.status = 'rework_requested';
        delete task.diagnostic;
        break;
      }
      case 'progress': {
        if (task.status !== 'running') throw new Error('任务不在 running 状态，不能回报进度');
        assertString(operation.message, 'progress message');
        if (operation.message.length > 2_000) throw new Error('progress message 不能超过 2000 个字符');
        if (!['agent', 'host'].includes(operation.source)) throw new Error('progress source 必须是 agent 或 host');
        if (operation.hostStatus && operation.source !== 'host') throw new Error('只有宿主查询可以回报 hostStatus');
        if (operation.hostStatus && !['running', 'completed', 'failed', 'unknown'].includes(operation.hostStatus)) throw new Error('hostStatus 必须是 running、completed、failed 或 unknown');
        const run = currentRun(task);
        const sessionId = operation.sessionId?.trim();
        // Native child startup is acknowledged by the host's real session URI; only then may starting become running.
        if (run?.status === 'starting' && operation.source === 'host' && sessionId && operation.hostStatus !== 'unknown' && operation.hostStatus !== 'failed') {
          const configuredAgent = task.execution?.agent ?? task.executor;
          const agent = run.agent ?? (configuredAgent && configuredAgent !== 'auto' ? configuredAgent : undefined);
          const sessionKind = agent === 'copilot' ? 'copilot-chat' : agent === 'dsh' ? 'dsh-subagent' : run.sessionRef?.kind ?? 'agent';
          run.status = 'running';
          if (agent) run.agent = agent;
          run.sessionRef = { ...(run.sessionRef ?? {}), kind: sessionKind, sessionId, workspaceRoot };
        }
        // A host may reject the request before a child session URI exists (for example, HTTP 403).
        // Keep that exact run terminally failed instead of leaving it in starting forever.
        if (run?.id && operation.runId === run.id && operation.source === 'host' && operation.hostStatus === 'failed') {
          run.status = 'failed';
          run.completedAt = new Date().toISOString();
          task.status = 'blocked';
          task.diagnostic = operation.message.trim() || '宿主执行失败';
        }
        // 子代理的精确 runId 首次主动回报，足以确认宿主返回的启动请求已进入执行态。
        if (run?.status === 'starting' && operation.source === 'agent' && operation.runId === run.id) run.status = 'running';
        const tool = operation.tool?.trim();
        if (tool && tool.length > 500) throw new Error('tool 不能超过 500 个字符');
        if (task.execution || task.attempt === undefined) {
          const unresolvedHostObservation = operation.source === 'host' && operation.hostStatus === 'unknown' && run?.status === 'starting';
          const terminalHostFailure = operation.source === 'host' && operation.hostStatus === 'failed' && run?.status === 'failed';
          if (!operation.runId || !run?.id || operation.runId !== run.id || (run.status !== 'running' && !unresolvedHostObservation && !terminalHostFailure)) throw new Error('运行 ID 缺失或不是当前有效运行');
        } else if (operation.attempt !== taskAttempt(task)) {
          throw new Error('进度对应的迭代已过期，请核对当前 attempt');
        }
        const currentSessionId = run?.sessionRef?.sessionId ?? task.sessionRef?.sessionId;
        if (currentSessionId && sessionId && currentSessionId !== sessionId) throw new Error('会话 ID 与当前运行记录不一致');
        if (run) {
          if (sessionId) run.sessionRef = { ...(run.sessionRef ?? {}), kind: run.sessionRef?.kind ?? run.agent ?? 'agent', sessionId, workspaceRoot };
          run.activity = { state: tool ? 'tool-running' : 'running', message: operation.message.trim(), source: operation.source, updatedAt: new Date().toISOString(), ...(operation.hostStatus ? { hostStatus: operation.hostStatus } : {}), ...(tool ? { tool } : {}), ...(sessionId ?? currentSessionId ? { sessionId: sessionId ?? currentSessionId } : {}) };
        } else {
          if (sessionId) task.sessionRef = { ...(task.sessionRef ?? {}), kind: task.sessionRef?.kind ?? task.executor ?? 'agent', sessionId };
          task.activity = { state: tool ? 'tool-running' : 'running', message: operation.message.trim(), source: operation.source, updatedAt: new Date().toISOString(), ...(operation.hostStatus ? { hostStatus: operation.hostStatus } : {}), ...(tool ? { tool } : {}), ...(sessionId ?? currentSessionId ? { sessionId: sessionId ?? currentSessionId } : {}) };
        }
        break;
      }
      case 'submit': {
        if (task.attempt === undefined) {
          const run = currentRun(task);
          if (!operation.runId || !run?.id || operation.runId !== run.id || run.status !== 'running') throw new Error('运行 ID 缺失或不是当前有效运行');
        } else if (operation.attempt !== task.attempt) throw new Error('结论对应的迭代已过期，请核对当前 attempt');
        if (task.status !== 'running') throw new Error('任务不在 running 状态，不能回写结论');
        const verdict = operation.verdict;
        if (!verdict || !['succeeded', 'blocked', 'failed'].includes(verdict.status) || typeof verdict.summary !== 'string' || typeof verdict.reason !== 'string' || (verdict.artifacts !== undefined && (!Array.isArray(verdict.artifacts) || verdict.artifacts.some(item => typeof item !== 'string')))) {
          blockRun(task, '未提供有效结构化结论'); break;
        }
        if ((verdict.status !== 'succeeded' && !verdict.reason.trim()) || (verdict.status === 'succeeded' && (verdict.reason.trim() || !verdict.summary.trim()))) {
          blockRun(task, '自报成功但未说明产出，或失败结论缺少原因'); break;
        }
        if (verdict.status === 'succeeded') {
          try {
            const content = await readWorkspaceFile(workspaceRoot, task.resultFile);
            if (!content.trim()) throw new Error('empty');
            if (task.previousResultHash && createHash('sha256').update(content).digest('hex') === task.previousResultHash) throw new Error('stale result');
          } catch {
            blockRun(task, '结果文件缺失、不可读、超出工作区、内容为空或仍为旧结果'); break;
          }
          const missing: string[] = [];
          for (const declared of operation.expectedOutputs ?? []) {
            try { await readWorkspaceFile(workspaceRoot, declared); } catch { missing.push(declared); }
          }
          if (missing.length) {
            blockRun(task, `节点声明的产出缺失: ${missing.join(', ')}`);
            break;
          }
        }
        task.verdict = verdict;
        const runtime = task.runtimes?.at(-1); if (runtime) { runtime.status = verdict.status; runtime.completedAt = new Date().toISOString(); }
        const activeRework = task.reworks?.find(item => item.id === task.currentRework); if (activeRework && verdict.status === 'succeeded') activeRework.status = 'completed';
        if (task.iterations?.length) task.iterations[task.iterations.length - 1].verdict = verdict;
        task.status = verdict.status === 'succeeded' ? 'completed' : verdict.status;
        if (verdict.status !== 'succeeded') task.diagnostic = verdict.reason;
        break;
      }
      case 'review': {
        if (operation.actor !== 'main') throw new Error('只有主 Agent 可以给出 reviewed；actor 仅作记录，不做身份认证');
        if (task.status !== 'completed') throw new Error('只有 completed 任务可以审查');
        assertString(operation.note, 'review note');
        task.reviewNote = operation.note;
        if (task.iterations?.length) task.iterations[task.iterations.length - 1].reviewNote = operation.note;
        if (operation.passed) { task.status = 'reviewed'; const current = task.reworks?.find(item => item.id === task.currentRework); if (current) current.status = 'reviewed'; delete task.currentRework; }
        else {
          const count = taskReworkCount(task);
          const id = `rework-${count + 1}`;
          const body = operation.reworkContent ?? `# 返工要求\n\n- 来源：主 Agent review\n- 原因：${operation.note}\n\n## 修改范围与验收\n遵循原任务的已确认范围和验收标准；若信息不足，暂停并向主 Agent 报告。`;
          await appendTaskRework(workspaceRoot, task, id, count + 1, body);
          task.reworks ??= [];
          const previous = task.reworks.find(item => item.id === task.currentRework);
          if (previous) previous.status = 'completed';
          task.reworks.push({ id, status: 'requested' });
          task.currentRework = id;
          task.status = 'rework_requested';
        }
        break;
      }
      case 'reworkIntent': {
        if (task.status !== 'rework_requested') throw new Error(`任务当前为 ${task.status}，没有待执行的返工`);
        if (taskAttempt(task) >= (operation.maxAttempts ?? task.maxAttempts ?? 3)) {
          task.status = 'blocked'; task.diagnostic = '已达最大迭代次数，需由主 Agent 或用户决定后续处理'; break;
        }
        if (task.attempt !== undefined) throw new Error('旧版迭代任务不能安全预留 runId，请由主 Agent 在原会话中手动返工');
        const previousRun = currentRun(task);
        if (!operation.startNewSession && previousRun && ['starting', 'running'].includes(previousRun.status)) {
          throw new Error(`运行 ${previousRun.id ?? ''} 仍在执行；等子代理执行 task checkpoint 到安全检查点后再派发返工`);
        }
        const session = taskSession(task);
        if (operation.startNewSession) {
          const previous = currentRun(task);
          if (previous && ['starting', 'running'].includes(previous.status)) {
            previous.status = 'interrupted';
            previous.completedAt = new Date().toISOString();
            delete previous.activity;
          }
        } else {
          const manual = session?.kind === 'manual';
          const hasWorkspace = typeof session?.workspaceRoot === 'string' && session.workspaceRoot.trim();
          const checkpointOnlyCopilot = session?.kind === 'copilot-chat' && Boolean(hasWorkspace);
          const identifiedExternal = (session?.kind === 'dsh-headless' || session?.kind === 'dsh-subagent' || session?.kind === 'codex-exec')
            && Boolean(session.sessionId?.trim() && hasWorkspace);
          const external = checkpointOnlyCopilot || identifiedExternal;
          if (!manual && !external) { task.status = 'blocked'; task.diagnostic = '原会话缺少可核验的会话 ID 或工作区，不能预留返工运行'; break; }
        }
        assertString(operation.runId, 'runId');
        if (task.runtimes?.some(runtime => runtime.id === operation.runId)) throw new Error(`运行 ID 已存在：${operation.runId}`);
        assertString(operation.resultFile, '新的 resultFile');
        const nextPath = assertInside(workspaceRoot, operation.resultFile);
        if (task.execution && resolve(workspaceRoot, task.resultFile) === nextPath) {
          try { task.previousResultHash = createHash('sha256').update(await readWorkspaceFile(workspaceRoot, task.resultFile)).digest('hex'); }
          catch { delete task.previousResultHash; }
        }
        const rework = task.reworks?.find(item => item.id === task.currentRework);
        if (rework) rework.status = 'running';
        task.runtimes ??= [];
        if (operation.agent !== undefined && (typeof operation.agent !== 'string' || !operation.agent.trim() || operation.agent === 'auto')) throw new Error('返工 Agent 必须是已解析的具体执行器');
        task.runtimes.push({ id: operation.runId, reworkId: task.currentRework, status: 'starting', startedAt: new Date().toISOString(),
          ...(operation.agent ? { agent: operation.agent } : {}),
          ...(!operation.startNewSession && previousRun?.agent ? { agent: previousRun.agent } : {}),
          ...(!operation.startNewSession && previousRun?.sessionRef ? { sessionRef: { ...previousRun.sessionRef } } : {}) });
        task.resultFile = operation.resultFile;
        task.status = 'running';
        delete task.verdict; delete task.reviewNote; delete task.diagnostic;
        break;
      }
      case 'rework': {
        if (task.status !== 'rework_requested') throw new Error(`任务当前为 ${task.status}，没有待执行的返工`);
        if (taskAttempt(task) >= (operation.maxAttempts ?? task.maxAttempts ?? 3)) { task.status = 'blocked'; task.diagnostic = '已达最大迭代次数，需由主 Agent 或用户决定后续处理'; break; }
        // 旧操作仅保留给内联历史任务；外部 Agent 必须走 reworkIntent + 适配器握手。
        const session = taskSession(task);
        const manual = session?.kind === 'manual';
        if (!operation.resumeConfirmed || !manual) { task.status = 'blocked'; task.diagnostic = '外部 Agent 返工必须通过适配器核验原会话；CLI 不自动新建会话'; break; }
        assertString(operation.resultFile, '新的 resultFile');
        const nextPath = assertInside(workspaceRoot, operation.resultFile);
        if (!task.execution && task.iterations?.some(item => resolve(workspaceRoot, item.resultFile) === nextPath)) throw new Error('每次迭代必须使用不同的结果文件，避免覆盖历史记录');
        if (task.execution && resolve(workspaceRoot, task.resultFile) === nextPath) { try { task.previousResultHash = createHash('sha256').update(await readWorkspaceFile(workspaceRoot, task.resultFile)).digest('hex'); } catch { delete task.previousResultHash; } }
        const rework = task.reworks?.find(item => item.id === task.currentRework); if (rework) rework.status = 'running';
        if (task.attempt !== undefined) { task.attempt += 1; task.dispatch = 'intent'; }
        else task.runtimes?.push({ id: operation.runId ?? `run-${randomUUID()}`, reworkId: task.currentRework, status: 'starting', startedAt: new Date().toISOString() });
        task.resultFile = operation.resultFile; task.status = 'running';
        delete task.verdict; delete task.reviewNote; delete task.diagnostic;
        task.iterations?.push({ attempt: task.attempt, resultFile: task.resultFile }); break;
      }
      case 'block':
        assertString(operation.reason, 'reason'); blockRun(task, operation.reason); if (task.currentRework) {
          task.status = 'rework_requested';
          const rework = task.reworks?.find(item => item.id === task.currentRework);
          if (rework?.status === 'running') rework.status = 'requested';
        } break;
    }
  }
  ledger.revision += 1;
  return ledger;
}

