import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DesignContext } from '../documents/design/context.js';
import { ledgerPath } from '../documents/design/context.js';
import { projectPath, validName } from '../project/config/index.js';
import { readLedger } from '../storage/ledger/index.js';
import type { TaskOrigin } from '../storage/ledger/types.js';
import { deriveFlowView } from '../controller/flow-state.js';

export type TaskRequestKind = TaskOrigin['kind'];

export interface StagedTaskRequest {
  id: string;
  designId: string;
  nodeId: string;
  kind: TaskRequestKind;
  targetTaskId?: string;
  content: string;
  reportedFrom: TaskOrigin['reportedFrom'];
  designFile: string;
  baselineDesignHash: string;
  createdAt: string;
  status: 'pending' | 'rejected';
  rejectionReason?: string;
  rejectedAt?: string;
}

const REQUEST_ROOT = '.spec/.cache/task-requests';
const REQUEST_KINDS = new Set<TaskRequestKind>(['user-rework', 'user-addition', 'scope-change']);

function requestDirectory(context: DesignContext): string {
  return path.posix.join(REQUEST_ROOT, context.designId);
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRequest(value: unknown, expectedDesignId: string): StagedTaskRequest {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.designId !== 'string'
    || typeof value.nodeId !== 'string'
    || value.designId !== expectedDesignId || typeof value.content !== 'string'
    || typeof value.designFile !== 'string' || typeof value.baselineDesignHash !== 'string'
    || typeof value.createdAt !== 'string' || !['pending', 'rejected'].includes(String(value.status))
    || !REQUEST_KINDS.has(value.kind as TaskRequestKind)
    || !isRecord(value.reportedFrom) || !['main', 'subagent'].includes(String(value.reportedFrom.kind))) {
    throw new Error('暂存的任务请求结构无效');
  }
  const reportedFrom: TaskOrigin['reportedFrom'] = {
    kind: value.reportedFrom.kind as 'main' | 'subagent',
    ...(typeof value.reportedFrom.taskId === 'string' ? { taskId: value.reportedFrom.taskId } : {}),
    ...(typeof value.reportedFrom.runId === 'string' ? { runId: value.reportedFrom.runId } : {}),
  };
  if (reportedFrom.kind === 'subagent' && (!reportedFrom.taskId || !reportedFrom.runId)) {
    throw new Error('子代理请求必须记录 taskId 和 runId');
  }
  if (value.kind === 'user-rework' && (typeof value.targetTaskId !== 'string' || !value.targetTaskId.trim())) {
    throw new Error('用户返工请求缺少 targetTaskId');
  }
  return {
    id: value.id,
    designId: value.designId,
    nodeId: value.nodeId,
    kind: value.kind as TaskRequestKind,
    ...(typeof value.targetTaskId === 'string' ? { targetTaskId: value.targetTaskId } : {}),
    content: value.content,
    reportedFrom,
    designFile: value.designFile,
    baselineDesignHash: value.baselineDesignHash,
    createdAt: value.createdAt,
    status: value.status as 'pending' | 'rejected',
    ...(typeof value.rejectionReason === 'string' ? { rejectionReason: value.rejectionReason } : {}),
    ...(typeof value.rejectedAt === 'string' ? { rejectedAt: value.rejectedAt } : {}),
  };
}

export async function stageTaskRequest(input: {
  root: string;
  context: DesignContext;
  kind: TaskRequestKind;
  content: string;
  nodeId?: string;
  targetTaskId?: string;
  sourceTaskId?: string;
  runId?: string;
}): Promise<StagedTaskRequest> {
  if (!REQUEST_KINDS.has(input.kind)) throw new Error('请求类型必须是 user-rework、user-addition 或 scope-change');
  const content = input.content.trim();
  if (!content) throw new Error('任务请求内容不能为空');
  if (Boolean(input.sourceTaskId) !== Boolean(input.runId)) throw new Error('子代理来源需要同时提供 --source-task 和 --run-id');

  const reportedFrom: TaskOrigin['reportedFrom'] = input.sourceTaskId && input.runId
    ? { kind: 'subagent', taskId: input.sourceTaskId, runId: input.runId }
    : { kind: 'main' };
  let sourceTaskNodeId: string | undefined;
  if (input.sourceTaskId && input.runId) {
    const ledgerFile = await projectPath(input.root, await ledgerPath(input.context));
    const ledger = await readLedger(ledgerFile);
    const sourceTask = ledger.tasks.find(task => task.id === input.sourceTaskId);
    if (!sourceTask) throw new Error(`来源 task 不存在：${input.sourceTaskId}`);
    const currentRun = sourceTask.runtimes?.at(-1);
    if (currentRun?.id !== input.runId || !['starting', 'running'].includes(currentRun.status)) {
      throw new Error(`运行 ID ${input.runId} 不是来源 task ${input.sourceTaskId} 当前有效运行`);
    }
    sourceTaskNodeId = sourceTask.nodeId;
  }

  if (input.kind === 'user-rework' && !input.targetTaskId) throw new Error('user-rework 请求需要 --target-task <taskId>');
  if (input.kind !== 'user-rework' && input.targetTaskId) throw new Error('--target-task 仅适用于 user-rework');
  const ledger = await readLedger(await projectPath(input.root, await ledgerPath(input.context)));
  const targetTask = input.targetTaskId ? ledger.tasks.find(task => task.id === input.targetTaskId) : undefined;
  if (input.targetTaskId && !targetTask) throw new Error(`返工目标 task 不存在：${input.targetTaskId}`);
  if (targetTask && !['running', 'completed', 'reviewed'].includes(targetTask.status)) {
    throw new Error(`返工目标 task ${targetTask.id} 当前为 ${targetTask.status}，不能接收返工`);
  }
  const requestedNodeId = input.nodeId ?? targetTask?.nodeId ?? sourceTaskNodeId;
  const candidates = input.context.flow.nodes.filter(node => node.taskExecution === true || (node.taskSplit === true && node.taskTarget === undefined));
  const candidateId = requestedNodeId ?? (candidates.length === 1 ? candidates[0].id : undefined);
  if (!candidateId) throw new Error('流程有多个编码执行节点；请用 --node 指定新任务归属节点');
  const candidate = input.context.flow.nodes.find(node => node.id === candidateId);
  const ownerId = candidate?.taskSplit === true && typeof candidate.taskTarget === 'string' ? candidate.taskTarget : candidateId;
  const owner = input.context.flow.nodes.find(node => node.id === ownerId);
  if (!owner || (owner.taskExecution !== true && !(owner.taskSplit === true && owner.taskTarget === undefined))) {
    throw new Error(`请求目标 ${candidateId} 不是编码 task 执行节点`);
  }
  if (input.kind === 'user-rework' && targetTask && owner.id !== targetTask.nodeId) {
    throw new Error(`返工目标 task ${targetTask.id} 属于节点 ${targetTask.nodeId}，不能挂到 ${owner.id}`);
  }
  if (input.kind !== 'user-rework' && sourceTaskNodeId && sourceTaskNodeId !== owner.id) throw new Error(`来源 task 属于 ${sourceTaskNodeId}，不能把请求改挂到 ${owner.id}`);
  const ownerView = deriveFlowView(ledger, input.context.flow).nodes.find(node => node.id === owner.id);
  const sourceTask = reportedFrom.taskId ? ledger.tasks.find(task => task.id === reportedFrom.taskId) : undefined;
  if (sourceTask) {
    if (sourceTask.status === 'pending') throw new Error(`来源 task ${sourceTask.id} 尚未开始，不能从它转交请求`);
  } else if (!ownerView || !['ready', 'running', 'reviewed'].includes(ownerView.status)) {
    throw new Error(`编码节点 ${owner.id} 当前为 ${ownerView?.status ?? 'pending'}，不能暂存用户请求`);
  }

  const designFile = path.posix.join(input.context.designRef, input.context.config.output.design.entry ?? 'index.md');
  const designAbsolute = await projectPath(input.root, designFile);
  let baselineDesignHash: string;
  try { baselineDesignHash = sha256(await readFile(designAbsolute, 'utf8')); }
  catch { throw new Error(`需求技术文档不存在：${designFile}；先确认该需求已初始化`); }

  const request: StagedTaskRequest = {
    id: `request-${randomUUID()}`,
    designId: input.context.designId,
    nodeId: owner.id,
    kind: input.kind,
    ...(input.targetTaskId ? { targetTaskId: input.targetTaskId } : {}),
    content,
    reportedFrom,
    designFile,
    baselineDesignHash,
    createdAt: new Date().toISOString(),
    status: 'pending',
  };
  const directory = await projectPath(input.root, requestDirectory(input.context));
  await mkdir(directory, { recursive: true });
  const destination = path.join(directory, `${request.id}.json`);
  const temporary = `${destination}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(request, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
  return request;
}

export async function readStagedTaskRequest(root: string, context: DesignContext, requestId: string): Promise<StagedTaskRequest> {
  validName(requestId, '请求 ID');
  if (!requestId.startsWith('request-')) throw new Error('请求 ID 格式无效');
  const file = await projectPath(root, path.posix.join(requestDirectory(context), `${requestId}.json`));
  try {
    const request = validateRequest(JSON.parse(await readFile(file, 'utf8')), context.designId);
    if (request.status !== 'pending') throw new Error(`请求 ${requestId} 已拒绝，不可再次登记任务`);
    return request;
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(`待处理请求不存在或已处理：${requestId}`);
    throw error;
  }
}

export async function listStagedTaskRequests(root: string, context: DesignContext): Promise<StagedTaskRequest[]> {
  const directory = await projectPath(root, requestDirectory(context));
  let entries;
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const ledgerFile = await projectPath(root, await ledgerPath(context));
  const ledger = await readLedger(ledgerFile);
  const consumed = new Set(ledger.tasks.map(task => task.origin?.requestId).filter((id): id is string => Boolean(id)));
  const requests: StagedTaskRequest[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const request = validateRequest(JSON.parse(await readFile(path.join(directory, entry.name), 'utf8')), context.designId);
    if (!consumed.has(request.id) && request.status === 'pending') requests.push(request);
  }
  return requests.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

export async function rejectStagedTaskRequest(root: string, context: DesignContext, requestId: string, reason: string): Promise<StagedTaskRequest> {
  const request = await readStagedTaskRequest(root, context, requestId);
  const file = await projectPath(root, path.posix.join(requestDirectory(context), `${requestId}.json`));
  const rejected: StagedTaskRequest = { ...request, status: 'rejected', rejectionReason: reason.trim(), rejectedAt: new Date().toISOString() };
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(rejected, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
  return rejected;
}

export async function assertDesignDocumentUpdated(root: string, request: StagedTaskRequest): Promise<void> {
  const file = await projectPath(root, request.designFile);
  let current: string;
  try { current = await readFile(file, 'utf8'); }
  catch { throw new Error(`需求技术文档无法读取：${request.designFile}`); }
  if (sha256(current) === request.baselineDesignHash) {
    throw new Error(`请求 ${request.id} 暂未处理：请先更新 ${request.designFile}，再创建任务文档`);
  }
}

export async function consumeTaskRequest(root: string, context: DesignContext, requestId: string): Promise<void> {
  const file = await projectPath(root, path.posix.join(requestDirectory(context), `${requestId}.json`));
  await rm(file, { force: true });
}
