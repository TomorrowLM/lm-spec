import { readFile } from 'node:fs/promises';
import { projectPath } from '../../project/config/index.js';
import { ledgerPath } from '../../documents/design/context.js';
import { readLedger } from '../../storage/ledger/index.js';
import { runOperation } from '../../runtime/client.js';
import { consumeTaskRequest, listStagedTaskRequests, readStagedTaskRequest, rejectStagedTaskRequest, stageTaskRequest, type TaskRequestKind } from '../../tasks/requests.js';
import { flagValue, requireValue, type ParsedArgs } from '../args.js';
import { output, requirePosition, resolveDesign } from '../shared.js';

const REQUEST_KINDS = new Set<TaskRequestKind>(['user-rework', 'user-addition', 'scope-change']);

export async function commandTaskRequest(root: string, parsed: ParsedArgs): Promise<void> {
  const action = parsed.positional.shift();
  if (action === 'list') {
    const context = await resolveDesign(root, parsed, 'task request list');
    const requests = await listStagedTaskRequests(root, context);
    output({ designId: context.designId, pendingRequests: requests });
    return;
  }
  if (action === 'reject') {
    const context = await resolveDesign(root, parsed, 'task request reject');
    const requestId = requirePosition(parsed, 0, 'task request reject', '<requestId> --reason "原因"');
    const request = await rejectStagedTaskRequest(root, context, requestId, requireValue(parsed.flags, 'reason', 'task request reject'));
    output({ message: '请求已拒绝并从待处理列表移除', requestId: request.id, reason: request.rejectionReason });
    return;
  }
  if (action === 'apply') {
    const context = await resolveDesign(root, parsed, 'task request apply');
    const requestId = requirePosition(parsed, 0, 'task request apply', '<requestId>');
    const request = await readStagedTaskRequest(root, context, requestId);
    if (request.kind !== 'user-rework') {
      output({ message: '这是独立新任务或范围调整请求；先更新 index.md，再执行 task add --request 登记新 task。', requestId, kind: request.kind, taskAddCommand: `lm-spec task add ${request.nodeId} --request ${requestId}` });
      return;
    }
    const taskId = request.targetTaskId;
    if (!taskId) throw new Error(`返工请求 ${requestId} 缺少 targetTaskId`);
    const relative = await ledgerPath(context);
    const ledger = await readLedger(await projectPath(root, relative));
    const task = ledger.tasks.find(item => item.id === taskId);
    if (!task?.task) throw new Error(`返工目标 task ${taskId} 没有任务文档`);
    const taskFile = await projectPath(root, task.task);
    const currentText = await readFile(taskFile, 'utf8');
    const requestMarker = `- 来源请求：${request.id}`;
    if (currentText.includes(requestMarker)) {
      await consumeTaskRequest(root, context, request.id);
      output({ message: '返工请求已写入任务文档，清理重复暂存项', taskId, taskFile: task.task, reworkId: task.currentRework, status: task.status });
      return;
    }
    const updated = await runOperation(root, relative, {
      type: 'requestRework', taskId, requestId: request.id, content: request.content, reportedFrom: request.reportedFrom,
    });
    const current = updated.tasks.find(item => item.id === taskId)!;
    await consumeTaskRequest(root, context, request.id);
    output({ message: `返工请求已追加到原任务：${taskId}`, requestId, taskId, taskFile: current.task, reworkId: current.currentRework, status: current.status,
      nextHint: current.status === 'rework_requested' && currentRunIsActive(current) ? `子代理在安全检查点执行 task checkpoint ${taskId} --run-id <当前runId>` : `执行 lm-spec task rework ${taskId}` });
    return;
  }
  if (action !== 'add') throw new Error('task request 需要 add|apply|list|reject');

  const context = await resolveDesign(root, parsed, 'task request add');
  const kind = requireValue(parsed.flags, 'kind', 'task request add') as TaskRequestKind;
  if (!REQUEST_KINDS.has(kind)) throw new Error('--kind 只能是 user-rework、user-addition 或 scope-change');
  const contentFlag = flagValue(parsed.flags, 'content');
  const fileFlag = flagValue(parsed.flags, 'file');
  if (Boolean(contentFlag) === Boolean(fileFlag)) throw new Error('task request add 需要且只能指定 --content 或 --file');
  const content = contentFlag ?? await readFile(await projectPath(root, fileFlag!), 'utf8');
  const request = await stageTaskRequest({
    root,
    context,
    kind,
    content,
    nodeId: flagValue(parsed.flags, 'node'),
    targetTaskId: flagValue(parsed.flags, 'target-task'),
    sourceTaskId: flagValue(parsed.flags, 'source-task'),
    runId: flagValue(parsed.flags, 'run-id'),
  });
  output({ message: '请求已暂存；尚未写入 tasks.json', ...request });
}

function currentRunIsActive(task: { runtimes?: { status: string }[] }): boolean {
  const status = task.runtimes?.at(-1)?.status;
  return status === 'starting' || status === 'running';
}
