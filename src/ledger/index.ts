import { randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export type TaskStatus = 'pending' | 'running' | 'blocked' | 'completed' | 'failed' | 'rework_requested' | 'reviewed';
export type NodeStatus = 'pending' | 'ready' | 'running' | 'waiting' | 'completed' | 'reviewed' | 'confirmed' | 'rejected' | 'blocked' | 'failed';
export interface FlowNode {
  id: string;
  type: string;
  dependsOn?: string[];
  status?: NodeStatus;
  /** 确认节点的人工结论与时间，仅由 confirm 写入，作为审计依据。 */
  decisionNote?: string;
  /** 给出结论的执行者，仅作记录，不做身份认证。 */
  decidedBy?: string;
  decidedAt?: string;
  /** doc 节点经确认写入的功能说明文件，作为完成依据。 */
  appliedTargets?: string[];
}
export interface Verdict { status: 'succeeded' | 'blocked' | 'failed'; summary: string; reason: string; artifacts?: string[]; }
export interface SessionRef { kind: string; sessionId?: string; [key: string]: unknown; }
export interface TaskInput { id: string; nodeId: string; title: string; dependsOn: string[]; executor: string; resultFile: string; resources?: string[]; maxAttempts?: number; }
export interface Iteration { attempt: number; resultFile: string; verdict?: Verdict; reviewNote?: string; reworkFile?: string; }
export interface Task extends TaskInput { status: TaskStatus; attempt: number; reworkCount: number; sessionRef?: SessionRef; verdict?: Verdict; reviewNote?: string; diagnostic?: string; dispatch?: 'intent' | 'started'; iterations: Iteration[]; }
export interface Ledger {
  schemaVersion: 1;
  revision: number;
  changeId: string;
  flow: string;
  /** 需求标题，仅用于简报与文档渲染；缺失时按 changeId 处理。 */
  title?: string;
  level?: string;
  /** 轻量路径合并评审的确认点，由中控按流程 classify 计算后一次性写入，作为门禁判定数据。 */
  mergedApprovals?: string[];
  /** 允许把上述确认点延后到同一次评审的节点集合（合并窗口）。 */
  mergeWindow?: string[];
  nodes: FlowNode[];
  tasks: Task[];
}

export type Operation =
  | { type: 'status' }
  | { type: 'addTask'; task: TaskInput }
  | { type: 'dispatchIntent'; taskId: string }
  | { type: 'markRunning'; taskId: string; sessionRef: SessionRef }
  | { type: 'submit'; taskId: string; attempt: number; verdict: Verdict; expectedOutputs?: string[] }
  | { type: 'review'; taskId: string; passed: boolean; actor: string; note: string; reworkFile?: string; reworkContent?: string }
  | { type: 'rework'; taskId: string; resumeConfirmed: boolean; resultFile?: string }
  | { type: 'block'; taskId: string; reason: string }
  | { type: 'confirm'; nodeId: string; approved: boolean; note?: string; actor?: string }
  | { type: 'docApplied'; nodeId: string; targets: string[] }
  | { type: 'syncNodes'; statuses: Record<string, NodeStatus> };

/** 中控推导状态的推进顺序：同步只允许前进，不允许回退。 */
const NODE_RANK: NodeStatus[] = ['pending', 'ready', 'waiting', 'running', 'blocked', 'failed', 'completed', 'reviewed'];
/** 人工结论为终态，只有 confirm 能写入；中控同步遇到这些状态一律跳过。 */
const HUMAN_NODE_STATUSES: NodeStatus[] = ['confirmed', 'rejected'];

export function createLedger(changeId: string, flow: string, nodes: FlowNode[], level?: string, merge?: { mergedApprovals?: string[]; mergeWindow?: string[]; title?: string }): Ledger {
  if (!changeId?.trim() || !flow?.trim() || !Array.isArray(nodes)) throw new Error('缺少 changeId、flow 或 nodes');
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
  if (mergedApprovals.length && !mergedApprovals.every(id => nodes.find(node => node.id === id)?.type === 'approval')) throw new Error('mergedApprovals 只能包含 approval 节点');
  return {
    schemaVersion: 1, revision: 0, changeId, flow,
    ...(merge?.title ? { title: merge.title } : {}),
    ...(level ? { level } : {}),
    ...(mergedApprovals.length ? { mergedApprovals, mergeWindow } : {}),
    nodes: nodes.map(node => ({ ...node, status: node.status ?? 'pending' })), tasks: [],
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

function assertString(value: unknown, field: string): asserts value is string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${field} is required`);
}

export async function applyOperation(input: Ledger, operation: Operation, workspaceRoot: string): Promise<Ledger> {
  const ledger = structuredClone(input);
  if (operation.type === 'status') return ledger;
  if (operation.type === 'addTask') {
    const task = operation.task;
    assertString(task.id, 'task.id'); assertString(task.nodeId, 'task.nodeId'); assertString(task.title, 'task.title');
    assertString(task.executor, 'task.executor'); assertString(task.resultFile, 'task.resultFile');
    if (!/^[A-Za-z0-9_-]+$/.test(task.id)) throw new Error('任务 ID 只能使用字母、数字、下划线和短横线');
    if (ledger.tasks.some(item => item.id === task.id)) throw new Error(`任务 ID 重复：${task.id}`);
    if (ledger.nodes.length && !ledger.nodes.some(node => node.id === task.nodeId)) throw new Error(`节点不存在：${task.nodeId}`);
    if (!Array.isArray(task.dependsOn) || task.dependsOn.some(id => !ledger.tasks.some(item => item.id === id))) throw new Error('任务依赖的前置任务不存在');
    if (task.maxAttempts !== undefined && (!Number.isInteger(task.maxAttempts) || task.maxAttempts < 1)) throw new Error('maxAttempts 必须是正整数');
    assertInside(workspaceRoot, task.resultFile);
    ledger.tasks.push({ ...task, status: 'pending', attempt: 1, reworkCount: 0, iterations: [{ attempt: 1, resultFile: task.resultFile }] });
  } else if (operation.type === 'confirm') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node || node.type !== 'approval') throw new Error('确认节点不存在');
    if (node.status !== 'waiting') throw new Error(`确认节点 ${operation.nodeId} 当前为 ${node.status}，尚未进入待确认状态`);
    node.status = operation.approved ? 'confirmed' : 'rejected';
    if (typeof operation.note === 'string' && operation.note.trim()) node.decisionNote = operation.note.trim();
    node.decidedBy = (typeof operation.actor === 'string' && operation.actor.trim()) ? operation.actor.trim() : 'main';
    node.decidedAt = new Date().toISOString();
  } else if (operation.type === 'docApplied') {
    const node = ledger.nodes.find(item => item.id === operation.nodeId);
    if (!node) throw new Error(`节点不存在：${operation.nodeId}`);
    if (node.type !== 'doc') throw new Error(`节点 ${operation.nodeId} 不是 doc 类型，不能用功能说明写入推进`);
    if (!Array.isArray(operation.targets) || !operation.targets.length) throw new Error('功能说明写入记录为空，不能判定节点完成');
    // 只有真正落库的文件才作为完成依据；未确认写入不得推进。
    for (const target of operation.targets) assertInside(workspaceRoot, target);
    node.appliedTargets = [...new Set([...(node.appliedTargets ?? []), ...operation.targets])];
    node.status = 'reviewed';
  } else if (operation.type === 'syncNodes') {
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
    switch (operation.type) {
      case 'dispatchIntent': {
        if (task.status !== 'pending') throw new Error('只有 pending 任务可以派发');
        if (task.dependsOn.some(id => taskFor(ledger, id).status !== 'reviewed')) throw new Error('前置任务依赖尚未 reviewed');
        const node = ledger.nodes.find(item => item.id === task.nodeId);
        const merged = ledger.mergedApprovals ?? [];
        const inWindow = merged.length > 0 && (ledger.mergeWindow ?? []).includes(task.nodeId);
        // 合并窗口内的节点把组内确认点延后到同一次评审；窗口外仍需 confirmed，HARD-GATE 不放宽。
        const gating = (node?.dependsOn ?? []).filter(id => !(inWindow && merged.includes(id)));
        if (gating.some(id => !['reviewed', 'confirmed'].includes(ledger.nodes.find(item => item.id === id)?.status ?? 'pending'))) throw new Error('所属节点的前置依赖尚未 reviewed 或 confirmed');
        task.status = 'running'; task.dispatch = 'intent'; break;
      }
      case 'markRunning':
        if (task.status !== 'running' && task.status !== 'blocked') throw new Error('任务不在 running 或 blocked 状态');
        if (!operation.sessionRef || typeof operation.sessionRef.kind !== 'string') throw new Error('缺少会话标识');
        if (task.sessionRef && JSON.stringify(task.sessionRef) !== JSON.stringify(operation.sessionRef)) throw new Error('会话标识与账本记录不一致，无法确认是原会话');
        task.status = 'running'; task.sessionRef = operation.sessionRef; task.dispatch = 'started'; delete task.diagnostic; break;
      case 'submit': {
        if (operation.attempt !== task.attempt) throw new Error('结论对应的迭代已过期，请核对当前 attempt');
        if (task.status !== 'running') throw new Error('任务不在 running 状态，不能回写结论');
        const verdict = operation.verdict;
        if (!verdict || !['succeeded', 'blocked', 'failed'].includes(verdict.status) || typeof verdict.summary !== 'string' || typeof verdict.reason !== 'string' || (verdict.artifacts !== undefined && (!Array.isArray(verdict.artifacts) || verdict.artifacts.some(item => typeof item !== 'string')))) {
          task.status = 'blocked'; task.diagnostic = '未提供有效结构化结论'; break;
        }
        if ((verdict.status !== 'succeeded' && !verdict.reason.trim()) || (verdict.status === 'succeeded' && (verdict.reason.trim() || !verdict.summary.trim()))) {
          task.status = 'blocked'; task.diagnostic = '自报成功但未说明产出，或失败结论缺少原因'; break;
        }
        if (verdict.status === 'succeeded') {
          try {
            if (!(await readWorkspaceFile(workspaceRoot, task.resultFile)).trim()) throw new Error('empty');
          } catch {
            task.status = 'blocked'; task.diagnostic = '结果文件缺失、不可读、超出工作区或内容为空'; break;
          }
          const missing: string[] = [];
          for (const declared of operation.expectedOutputs ?? []) {
            try { await readWorkspaceFile(workspaceRoot, declared); } catch { missing.push(declared); }
          }
          if (missing.length) {
            task.status = 'blocked';
            task.diagnostic = `节点声明的产出缺失: ${missing.join(', ')}`;
            break;
          }
        }
        task.verdict = verdict;
        task.iterations[task.iterations.length - 1].verdict = verdict;
        task.status = verdict.status === 'succeeded' ? 'completed' : verdict.status;
        if (verdict.status !== 'succeeded') task.diagnostic = verdict.reason;
        break;
      }
      case 'review': {
        if (operation.actor !== 'main') throw new Error('只有主 Agent 可以给出 reviewed；actor 仅作记录，不做身份认证');
        if (task.status !== 'completed') throw new Error('只有 completed 任务可以审查');
        assertString(operation.note, 'review note');
        task.reviewNote = operation.note;
        task.iterations[task.iterations.length - 1].reviewNote = operation.note;
        if (operation.passed) task.status = 'reviewed';
        else {
          const reworkPath = operation.reworkFile ?? `reworks/${task.id}-rework-${task.reworkCount + 1}.md`;
          const target = assertInside(workspaceRoot, reworkPath);
          await mkdir(dirname(target), { recursive: true });
          const realRoot = await realpath(workspaceRoot); const realDir = await realpath(dirname(target)); assertInside(realRoot, join(realDir, 'file'));
          // 正文由 CLI 按项目/内置模板渲染；直连运行进程时回退到内置骨架，保证返工文档不缺位。
          const body = operation.reworkContent ?? `# 返工要求\n\n- 任务：${task.id}（${task.title}）\n- 原结果：${task.resultFile}\n- 当前迭代：${task.attempt}\n\n## 问题与证据\n\n${operation.note}\n\n## 修改范围与验收\n\n遵循原任务的已确认范围和验收标准；若信息不足，暂停并向主 Agent 报告。\n`;
          await writeFile(target, body, { encoding: 'utf8', flag: 'wx' });
          task.iterations[task.iterations.length - 1].reworkFile = reworkPath;
          task.reworkCount += 1; task.status = 'rework_requested';
        }
        break;
      }
      case 'rework': {
        if (task.status !== 'rework_requested') throw new Error(`任务当前为 ${task.status}，没有待执行的返工`);
        if (task.attempt >= (task.maxAttempts ?? 3)) { task.status = 'blocked'; task.diagnostic = '已达最大迭代次数，需由主 Agent 或用户决定后续处理'; break; }
        // 内联任务的「原会话」就是主 Agent 自身，无需会话 ID；宿主任务必须能定位原会话。
        const continuable = task.sessionRef?.kind === 'manual' || Boolean(task.sessionRef?.sessionId);
        if (!operation.resumeConfirmed || !continuable) { task.status = 'blocked'; task.diagnostic = '无法确认原会话，需人工处理；CLI 不自动新建会话'; break; }
        assertString(operation.resultFile, '新的 resultFile');
        const nextPath = assertInside(workspaceRoot, operation.resultFile);
        if (task.iterations.some(item => resolve(workspaceRoot, item.resultFile) === nextPath)) throw new Error('每次迭代必须使用不同的结果文件，避免覆盖历史记录');
        task.attempt += 1; task.resultFile = operation.resultFile; task.status = 'running'; task.dispatch = 'intent';
        delete task.verdict; delete task.reviewNote; delete task.diagnostic;
        task.iterations.push({ attempt: task.attempt, resultFile: task.resultFile }); break;
      }
      case 'block':
        assertString(operation.reason, 'reason'); task.status = 'blocked'; task.diagnostic = operation.reason; break;
    }
  }
  ledger.revision += 1;
  return ledger;
}

export async function readLedger(filePath: string): Promise<Ledger> {
  const data: unknown = JSON.parse(await readFile(filePath, 'utf8'));
  if (!data || typeof data !== 'object' || (data as Ledger).schemaVersion !== 1 || !Array.isArray((data as Ledger).nodes) || !Array.isArray((data as Ledger).tasks) || !Number.isInteger((data as Ledger).revision)) throw new Error('账本结构无效');
  return data as Ledger;
}

export async function writeLedger(filePath: string, ledger: Ledger): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, filePath);
  } finally { await rm(temporary, { force: true }); }
}
