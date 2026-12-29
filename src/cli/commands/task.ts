import { activeNode, requireResources } from '../../nodes/shared/conditions.js';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentRun, taskAttempt, taskReworkCount, taskSession } from '../../tasks/state.js';
import { readLedger } from '../../storage/ledger/index.js';
import type { FlowNode, Ledger, TaskOrigin, Verdict } from '../../storage/ledger/types.js';
import { adapterKinds, createAdapter, detectHost, hasAdapter } from '../../adapters/index.js';
import { applyNodeResources, loadFlow, projectPath, readLayered, readYaml, validName, type PlainObject } from '../../project/config/index.js';
import { hasFlag, flagValue, parseArgs, requireValue, workspaceRoot, type ParsedArgs } from '../args.js';
import { mergePlan } from '../../controller/flow-state.js';
import { runOperation } from '../../runtime/client.js';
import { registerActiveTaskProject } from '../../resources/active-task-projects.js';
import { runtimeEndpoint } from '../../runtime/index.js';
import { classifyChange, createDesignContext, evidencePath, ledgerPath, loadProjectContext, nodeVariables, openDesign, expandPlaceholders, taskResultPath, today, type DesignContext } from '../../documents/design/context.js';
import { nodeOutputPaths, nodeOutputSpecs } from '../../nodes/shared/outputs.js';
import { listTemplateNames, renderTemplate, resolveTemplate } from '../../documents/templates/index.js';
import { previewInit, applyInit, renderLmSpecSkillContent, type InitApplyResult, type InitPreview } from '../../project/init/index.js';
import { applyGuide, previewGuide, type GuidePreview } from '../../documents/guide/index.js';
import { listSharedSkills } from '../../resources/skills/index.js';
import { probeResources } from '../../resources/probe.js';
import { type ResourceProbe } from '../../resources/types.js';
import { previewSkillInstall, applySkillInstall, type SkillInstallApplyResult, type SkillInstallPreview, type SkillInstallTarget } from '../../resources/skills/install.js';
import { loadCatalog } from '../../resources/catalog/index.js';
import { loadAgents, type AgentDefinition } from '../../resources/agents/index.js';
import { previewMcpConfig, expandMcpConfigTargets, applyMcpConfig, type McpAgent, type McpConfigPreview, type McpConfigApplyResult, type McpScope } from '../../mcp/config/index.js';
import { previewResourceConfig, applyResourceConfig, previewUserResources, applyUserResources, type ResourceConfigPreview } from '../../project/config/user-resources.js';
import { refreshCache, CONFIG_CACHE_PATH, FLOW_CACHE_DIR } from '../../project/config/cache.js';
import { afterGitNexusInit, parseGitNexusChoice } from '../wizard/gitnexus.js';
import { initWizard } from '../wizard/init.js';
import { WizardCancel, runSteps, type WizardIO, type WizardStep } from '../wizard/engine.js';
import { createTextIO } from '../wizard/text.js';
import { createTuiIO } from '../wizard/tui.js';
import { applyClean, previewClean, type CleanPreview } from '../../project/clean/index.js';
import { recordHumanDecisions } from '../../nodes/human.js';
import { advanceGuideSyncActions } from '../../actions/guide/sync.js';
import { assertNodeInputsComplete, nodeInputContext } from '../../nodes/shared/inputs.js';
import { selectDispatchAgent, startAgentTask } from '../../nodes/agent.js';
import { checkDeclaredOutputs } from '../../nodes/shared/validation.js';
import { resolveReworkContext, resumeOriginalSession, reworkWorkspaceMismatch } from '../../tasks/rework.js';
import { createTask, prepareTaskNode } from '../../tasks/create.js';
import { nextBugId } from '../../tasks/id.js';
import { taskWorkspaceRoot } from '../../tasks/workspace.js';
import { taskStatusView } from '../../tasks/status.js';
import { buildSubagentHandoffRequest } from '../../tasks/handoff.js';
import { buildNewSessionReworkPrompt, buildResumeReworkPrompt, buildSubagentTaskHandoffPrompt, buildTaskDispatchPrompt } from '../../prompts/task-execution.js';
import { renderTaskIntentPrompt } from '../../prompts/task-requests.js';
import { assertDesignDocumentUpdated, consumeTaskRequest, readStagedTaskRequest } from '../../tasks/requests.js';
import { deriveProjectFlowView } from '../../orchestration/flow-sync.js';

import { output, readJsonFile, syncNodeStatuses, resolveDesign, requirePosition, nextTaskId, currentLedger, taskBrief } from '../shared.js';
import { mcpDeclarations } from '../../mcp/config/declarations.js';
import { ACTION_IDS } from '../../actions/registry.js';
export async function commandStart(root: string, parsed: ParsedArgs): Promise<void> {
  const slug = parsed.positional[0];
  if (!slug) throw new Error('start 需要 <slug>');
  validName(slug, '需求标识');
  const base = await loadProjectContext(root);
  const flow = flagValue(parsed.flags, 'flow') ?? base.config.flows.default;
  const context = await createDesignContext(root, slug, flow, flagValue(parsed.flags, 'date'));
  const nodes: FlowNode[] = context.flow.nodes.map(node => ({ id: node.id, type: node.type,
    ...(node.execution ? { execution: node.execution } : {}),
    taskSplit: node.taskSplit === true,
    ...(typeof node.taskTarget === 'string' ? { taskTarget: node.taskTarget } : {}), taskExecution: node.taskExecution === true,
    action: node.action, userInputs: node.userInputs, resources: node.resources,
    missingResources: node.missingResources, transitions: node.transitions, conditionValues: node.conditionValues,
    ...(node.bugApproval === true ? { bugApproval: true } : {}), dependsOn: node.dependsOn ?? [] }));
  const relative = await ledgerPath(context);
  const title = flagValue(parsed.flags, 'title') ?? slug;
  const requested = flagValue(parsed.flags, 'level');
  if (requested && !['full', 'lightweight'].includes(requested)) throw new Error('level 只能是 full 或 lightweight');
  const judged = classifyChange(context.flow, `${title} ${flagValue(parsed.flags, 'note') ?? ''}`);
  const level = requested ?? judged.level;
  const levelSource = requested ? '命令行显式指定' : judged.source;
  await mkdir(context.designDir, { recursive: true });
  for (const dir of [context.config.output.design.tasksDir ?? 'tasks', 'results', 'evidence', 'assets', ...(context.flowName === 'bugfix' ? ['bugfix'] : [])]) await mkdir(await projectPath(root, path.posix.join(context.designRef, dir)), { recursive: true });
  const plan = mergePlan(context.flow, level);
  const ledger = await runOperation(root, relative, { type: 'initialize', designId: context.designId, flow: context.flowName, nodes, level, title, ...plan });
  const entryRelative = path.posix.join(context.designRef, context.config.output.design.entry ?? 'index.md');
  const entryAbsolute = await projectPath(root, entryRelative);
  await mkdir(path.dirname(entryAbsolute), { recursive: true });
  // 入口文件只记本次需求的定位信息；文档骨架随节点产出，见 dispatch 简报。
  await writeFile(entryAbsolute, `# ${title}\n\n- 流程：${context.flowName}\n- 需求级别：${level}（${levelSource}${judged.matched.length ? `；命中 ${judged.matched.join('、')}` : ''}）\n`, { encoding: 'utf8', flag: 'wx' });
  const view = await deriveProjectFlowView(root, context, ledger);
  output({ message: `需求已创建：${context.designId}`, ledgerPath: relative, entryFile: entryRelative, level, levelSource, matched: judged.matched, mergedApprovals: plan.mergedApprovals, flowStatus: view.flowStatus, next: view.nextActions });
}

/** CJK 名称按字符数 padEnd 会错位，按东亚宽度补齐空格。 */
export function padDisplay(value: string, width: number): string {
  let columns = 0;
  for (const char of value) columns += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(char) ? 2 : 1;
  return value + ' '.repeat(Math.max(1, width - columns));
}

export async function renderStatus(root: string, context: DesignContext, full = false): Promise<void> {
  const { ledger } = await currentLedger(root, context);
  const view = await deriveProjectFlowView(root, context, ledger);
  const activeNodes = view.nodes.filter(node => !['completed', 'reviewed'].includes(node.status));
  const visibleNodes = full ? view.nodes : activeNodes;
  const lines = [
    `需求：${context.designId}    流程：${context.flowName}    流程状态：${view.flowStatus}${full ? `    级别：${ledger.level ?? 'full'}` : ''}`,
    ...(!full ? [`待处理节点：${activeNodes.length}/${view.nodes.length}`] : []),
    '',
    ...(visibleNodes.length ? visibleNodes.map(node => {
      const suffix = node.tasks.length ? `任务 ${node.tasks.length}（${node.tasks.map(task => `${task.status}/${taskStatusLabel(taskStatusView(task).status)}`).join('；')}）` : (node.hint || '');
      return `${padDisplay(node.name, 24)}${padDisplay(node.status, 12)}${suffix}`;
    }) : ['无待处理节点']),
    ...(full ? ledger.tasks.filter(task => task.status === 'running').map(task => {
      const observation = taskStatusView(task);
      const activity = observation.activity;
      const detail = activity?.state === 'tool-running'
        ? `；${activity.message}，等待工具返回${activity.tool ? `（${activity.tool}）` : ''}`
        : activity ? `；最近回报：${activity.message}（${activity.updatedAt}）` : '';
      return `任务 ${task.id} Agent 状态：${taskStatusLabel(observation.status)}${detail}`;
    }) : []),
    ...(full ? ledger.tasks.filter(task => task.status === 'running' && currentRun(task)?.status === 'starting').map(task => `任务 ${task.id} 启动结果未确认（${currentRun(task)?.id}）；请检查宿主，勿重复派发。`) : []),
    '',
    '下一步：',
    ...(view.nextActions.length ? view.nextActions.map(action => `  ${action}`) : ['  无待办；可 lm-spec task check']),
  ];
  output(lines.join('\n'));
}

export async function commandNext(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'next', 0);
  const { ledger } = await currentLedger(root, context);
  const limit = Number(flagValue(parsed.flags, 'limit') ?? 3);
  const view = await deriveProjectFlowView(root, context, ledger);
  const actionable = view.nodes.filter(node => ['ready', 'waiting'].includes(node.status)).slice(0, Number.isFinite(limit) ? limit : 3);
  output({ flowStatus: view.flowStatus, nodes: actionable, nextActions: view.nextActions });
}

export async function commandApproval(root: string, parsed: ParsedArgs, approved: boolean): Promise<void> {
  const command = approved ? 'confirm' : 'reject';
  const target = requirePosition(parsed, 0, command, approved ? '<node> 与 --design <slug>' : '<node> --reason "..." --design <slug>');
  const context = await resolveDesign(root, { ...parsed, positional: [] }, command);
  const relative = await ledgerPath(context);
  await syncNodeStatuses(root, context, relative);
  const note = approved ? requireValue(parsed.flags, 'note', 'confirm') : requireValue(parsed.flags, 'reason', 'reject');
  const wanted = target.split(',').map(item => item.trim()).filter(Boolean);
  output(await recordHumanDecisions(root, context, relative, wanted, approved, note, flagValue(parsed.flags, 'actor')));
}

export async function commandTaskAdd(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'task add');
  const nodeId = requirePosition(parsed, 0, 'task add', '<node> --title "..." --design <slug>');
  const prepared = await prepareTaskNode(root, context, nodeId);
  const title = requireValue(parsed.flags, 'title', 'task add');
  const dependsOn = (flagValue(parsed.flags, 'depends-on') ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const bugIds = (flagValue(parsed.flags, 'bugs') ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const resources = (flagValue(parsed.flags, 'resource') ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const writeScope = (flagValue(parsed.flags, 'write-scope') ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const mode = flagValue(parsed.flags, 'mode');
  if (mode && mode !== 'inline' && mode !== 'subagent') throw new Error('--mode 只能是 inline 或 subagent');
  if (mode && hasFlag(parsed.flags, 'manual')) throw new Error('--mode 与 --manual 不能同时使用');
  const requestId = flagValue(parsed.flags, 'request');
  let origin: TaskOrigin | undefined;
  let requestContent: string | undefined;
  if (requestId) {
    const request = await readStagedTaskRequest(root, context, requestId);
    if (request.kind === 'user-rework') throw new Error(`请求 ${requestId} 是原 task 返工；请执行 lm-spec task request apply ${requestId}，不要新建 task`);
    if (request.nodeId !== prepared.node.id) throw new Error(`请求归属节点为 ${request.nodeId}，请在该节点登记 task`);
    const alreadyCreated = prepared.ledger.tasks.find(task => task.origin?.requestId === request.id);
    if (alreadyCreated) {
      await consumeTaskRequest(root, context, request.id);
      output({ message: `请求已关联任务：${alreadyCreated.id}`, requestId: request.id, taskId: alreadyCreated.id, sourceRouteId: alreadyCreated.sourceRouteId ?? null });
      return;
    }
    await assertDesignDocumentUpdated(root, request);
    origin = { kind: request.kind, requestId: request.id, reportedFrom: request.reportedFrom, designFile: request.designFile };
    requestContent = request.content;
  }
  await registerActiveTaskProject(root);
  output(await createTask(root, context, prepared, { nodeId, title, id: flagValue(parsed.flags, 'id'), dependsOn, resources, writeScope,
    bugIds, agent: flagValue(parsed.flags, 'agent') ?? 'auto', manual: hasFlag(parsed.flags, 'manual'), mode: mode as 'inline' | 'subagent' | undefined, parallel: hasFlag(parsed.flags, 'parallel'), origin, requestContent }));
  if (requestId) await consumeTaskRequest(root, context, requestId);
}

export async function commandBugAdd(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'bug add');
  if (context.flowName !== 'bugfix') throw new Error('bug add 仅适用于 bugfix 流程');
  const sourceId = requireValue(parsed.flags, 'source-id', 'bug add');
  const title = requireValue(parsed.flags, 'title', 'bug add');
  const sourceUrl = flagValue(parsed.flags, 'url');
  const relative = await ledgerPath(context);
  const ledgerFile = await projectPath(root, relative);
  const ledger = await readLedger(ledgerFile);
  const existing = ledger.bugs?.find(bug => bug.source === 'yunxiao' && bug.sourceId === sourceId);
  if (existing) throw new Error(`云效工作项 ${sourceId} 已登记为 ${existing.id}`);

  const template = await resolveTemplate(root, context.templatesDir, 'bugfix/bug-record');
  if (!template) throw new Error(`缺少 Bug 模板：${context.templatesDir}/bugfix/bug-record.md`);
  const bugId = nextBugId(ledger);
  const bugFile = path.posix.join(context.designRef, 'bugfix', `${bugId}.md`);
  const absoluteBugFile = await projectPath(root, bugFile);
  await mkdir(path.dirname(absoluteBugFile), { recursive: true });
  const rendered = renderTemplate(template.content, {
    ...nodeVariables(context), bugId, bugTitle: title, sourceId, sourceUrl: sourceUrl ?? '', date: today(),
  });
  await writeFile(absoluteBugFile, rendered.text, { encoding: 'utf8', flag: 'wx' });
  try {
    const updated = await runOperation(root, relative, {
      type: 'addBug', bug: { id: bugId, source: 'yunxiao', sourceId, title, ...(sourceUrl ? { sourceUrl } : {}), file: bugFile },
    });
    output({ message: `Bug 已登记：${bugId}`, designId: context.designId, revision: updated.revision, bug: updated.bugs?.find(item => item.id === bugId), file: bugFile });
  } catch (error) {
    // 运行进程可能已写入账本但响应中断；只清理没有账本记录的孤立文件。
    const latest = await readLedger(ledgerFile).catch(() => undefined);
    if (!latest?.bugs?.some(item => item.id === bugId)) await rm(absoluteBugFile, { force: true });
    throw error;
  }
}

export async function commandTaskList(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'task list');
  const { ledger } = await currentLedger(root, context);
  const status = flagValue(parsed.flags, 'status');
  const tasks = ledger.tasks.filter(task => !status || task.status === status);
  output(tasks.map(task => ({
    id: task.id,
    node: task.nodeId,
    sourceRouteId: task.sourceRouteId ?? null,
    title: task.title,
    status: task.status,
    ...(hasFlag(parsed.flags, 'full') ? {
      agentStatus: taskStatusView(task).status,
      activity: currentRun(task)?.activity ?? task.activity ?? null,
      runId: currentRun(task)?.id ?? null,
      reworkCount: taskReworkCount(task),
      resultFile: task.resultFile,
      session: taskSession(task) ?? null,
      diagnostic: task.diagnostic ?? null,
    } : {}),
  })));
}

export async function commandTaskReset(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'task reset');
  const rawIds = parsed.positional.flatMap(value => value.split(',')).map(value => value.trim()).filter(Boolean);
  if (!rawIds.length) throw new Error('task reset 需要 <taskId[,taskId...]>');
  const note = requireValue(parsed.flags, 'note', 'task reset');
  const relative = await ledgerPath(context);
  const before = await readLedger(await projectPath(root, relative));
  const current = rawIds.map(id => {
    const task = before.tasks.find(item => item.id === id);
    if (!task) throw new Error(`任务不存在：${id}`);
    return { id, from: task.status, runId: currentRun(task)?.id ?? null };
  });
  const updated = await runOperation(root, relative, { type: 'resetTasks', taskIds: rawIds, note });
  await registerActiveTaskProject(root);
  output({ message: '任务账本状态已初始化为 pending', designId: context.designId, revision: updated.revision, reset: current.map(item => ({ ...item, to: 'pending' })), warning: '此次操作只重置账本状态并保留运行历史；不会停止宿主中可能仍在运行的 Agent。' });
}

export async function commandTaskConfigure(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'task configure');
  const raw = requireValue(parsed.flags, 'task-scopes', 'task configure');
  const note = requireValue(parsed.flags, 'note', 'task configure');
  const rawMode = flagValue(parsed.flags, 'mode') ?? 'subagent';
  if (rawMode !== 'inline' && rawMode !== 'subagent') throw new Error('--mode 只能是 inline 或 subagent');
  const mode: 'inline' | 'subagent' = rawMode;
  const tasks = raw.split(';').map(entry => {
    const separator = entry.indexOf('=');
    if (separator <= 0 || separator === entry.length - 1) throw new Error('--task-scopes 格式为 taskId=绝对路径;taskId=绝对路径');
    return { taskId: entry.slice(0, separator).trim(), mode, parallel: hasFlag(parsed.flags, 'parallel'), writeScope: [entry.slice(separator + 1).trim()] };
  });
  const relative = await ledgerPath(context);
  const updated = await runOperation(root, relative, { type: 'configureTasks', tasks, note });
  output({ message: '任务执行方式已更新', designId: context.designId, revision: updated.revision, tasks: tasks.map(item => {
    const task = updated.tasks.find(candidate => candidate.id === item.taskId)!;
    return { id: task.id, status: task.status, execution: task.execution, writeScope: task.writeScope };
  }), note: '仅更新任务执行配置；没有派发或启动子代理。' });
}

function taskStatusLabel(status: ReturnType<typeof taskStatusView>['status']): string {
  return ({ running: '运行中', completed: '已完成', failed: '失败', blocked: '受阻', unknown: '状态未知' })[status];
}

export async function commandTaskProgress(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'progress');
  const taskId = requirePosition(parsed, 0, 'progress', '<taskId> --message "..."');
  const relative = await ledgerPath(context);
  const before = await readLedger(path.join(root, relative));
  const task = before.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  const message = requireValue(parsed.flags, 'message', 'task progress');
  const sourceValue = flagValue(parsed.flags, 'source') ?? 'agent';
  if (sourceValue !== 'agent' && sourceValue !== 'host') throw new Error('--source 只能是 agent 或 host');
  const hostStatus = flagValue(parsed.flags, 'host-status');
  if (hostStatus && (sourceValue !== 'host' || !['running', 'completed', 'failed', 'unknown'].includes(hostStatus))) throw new Error('--host-status 仅适用于 --source host，且只能是 running|completed|failed|unknown');
  const operation = {
    type: 'progress' as const,
    taskId,
    ...(flagValue(parsed.flags, 'run-id') ? { runId: flagValue(parsed.flags, 'run-id') } : task.execution || task.attempt === undefined ? {} : { attempt: taskAttempt(task) }),
    message,
    source: sourceValue as 'agent' | 'host',
    ...(hostStatus ? { hostStatus: hostStatus as 'running' | 'completed' | 'failed' | 'unknown' } : {}),
    ...(flagValue(parsed.flags, 'tool') ? { tool: flagValue(parsed.flags, 'tool') } : {}),
    ...(flagValue(parsed.flags, 'session-id') ? { sessionId: flagValue(parsed.flags, 'session-id') } : {}),
  };
  const updated = await runOperation(root, relative, operation);
  const current = updated.tasks.find(item => item.id === taskId)!;
  const view = taskStatusView(current);
  output({ taskId, taskStatus: current.status, agentStatus: view.status, activity: currentRun(current)?.activity ?? current.activity ?? null });
}

/** A child checks the ledger at a safe point and acknowledges a newly requested rework. */
export async function commandTaskCheckpoint(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'task checkpoint', '<taskId> --run-id <id>');
  const context = await resolveDesign(root, parsed, 'task checkpoint');
  const runId = requireValue(parsed.flags, 'run-id', 'task checkpoint');
  const { relative, ledger } = await currentLedger(root, context);
  const initialTask = ledger.tasks.find(item => item.id === taskId);
  if (!initialTask) throw new Error(`任务不存在：${taskId}`);
  let task = initialTask;
  let run = task.runtimes?.find(item => item.id === runId);
  if (!run) throw new Error(`运行 ID ${runId} 不属于任务 ${taskId}`);
  const waitForRework = hasFlag(parsed.flags, 'wait-for-rework');
  const timeoutRaw = flagValue(parsed.flags, 'timeout-ms');
  const timeoutMs = timeoutRaw === undefined ? undefined : Number(timeoutRaw);
  if (waitForRework && timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0)) {
    throw new Error('--timeout-ms 必须是非负安全整数');
  }
  const startedAt = Date.now();
  let rework = task.currentRework ? task.reworks?.find(item => item.id === task.currentRework) : undefined;
  if (rework && run.reworkId === rework.id) {
    output({ action: 'continue', taskId, runId, status: task.status });
    return;
  }
  if (!rework && !waitForRework) {
    output({ action: 'continue', taskId, runId, status: task.status });
    return;
  }
  if (!rework && waitForRework) {
    while (timeoutMs === undefined || Date.now() - startedAt < timeoutMs) {
      await new Promise(resolve => setTimeout(resolve, 500));
      const latest = (await currentLedger(root, context)).ledger.tasks.find(item => item.id === taskId);
      if (!latest) throw new Error(`任务不存在：${taskId}`);
      const latestRework = latest.currentRework ? latest.reworks?.find(item => item.id === latest.currentRework) : undefined;
      if (latestRework && latestRework.id !== run.reworkId) {
        task = latest;
        const latestRun = task.runtimes?.find(item => item.id === runId);
        if (!latestRun) throw new Error(`运行 ID ${runId} 不属于任务 ${taskId}`);
        run = latestRun;
        rework = latestRework;
        break;
      }
      if (latest.status === 'blocked' || latest.status === 'failed') {
        output({ action: 'handoff_blocked', taskId, runId, status: latest.status, reason: latest.diagnostic ?? '任务进入阻塞状态' });
        process.exitCode = 1;
        return;
      }
    }
    if (!rework) {
      output({ action: 'wait_timeout', taskId, runId, reworkId: null, waitedMs: Date.now() - startedAt,
        nextHint: '尚未登记返工；可以继续等待，或由主会话登记返工后再次检查账本' });
      process.exitCode = 1;
      return;
    }
  }
  if (!rework) throw new Error(`任务 ${taskId} 没有可读取的返工记录`);
  if (task.status === 'rework_requested' && ['starting', 'running'].includes(run.status)) {
    await runOperation(root, relative, { type: 'checkpoint', taskId, runId });
  } else if (run.status !== 'paused_for_rework') {
    throw new Error(`运行 ${runId} 当前为 ${run.status}，不能确认返工检查点`);
  }
  if (!waitForRework) {
    const current = (await currentLedger(root, context)).ledger.tasks.find(item => item.id === taskId)!;
    const brief = current.task ? await readFile(await projectPath(root, current.task), 'utf8') : '';
    output({ action: 'pause_for_rework', taskId, runId, reworkId: current.currentRework, taskFile: current.task,
      status: current.status, brief, nextHint: '保存进度并停止修改；主会话确认暂停后登记返工 runtime。' });
    return;
  }

  while (timeoutMs === undefined || Date.now() - startedAt < timeoutMs) {
    await new Promise(resolve => setTimeout(resolve, 500));
    const latest = (await currentLedger(root, context)).ledger.tasks.find(item => item.id === taskId);
    if (!latest) throw new Error(`任务不存在：${taskId}`);
    const nextRun = currentRun(latest);
    const latestRework = latest.currentRework ? latest.reworks?.find(item => item.id === latest.currentRework) : undefined;
    if (latestRework?.id === rework.id && nextRun?.id && nextRun.id !== runId && nextRun.reworkId === rework.id) {
      const oldSession = run.sessionRef;
      const nextSession = nextRun.sessionRef;
      const sameCopilotSession = oldSession?.kind === 'copilot-chat' && nextSession?.kind === oldSession.kind
        && nextSession.workspaceRoot === oldSession.workspaceRoot
        && (oldSession.sessionId ? nextSession.sessionId === oldSession.sessionId : !nextSession.sessionId);
      if (!sameCopilotSession) {
        output({ action: 'new_session_required', taskId, runId, nextRunId: nextRun.id, reworkId: rework.id,
          reason: '新 runtime 未指向同一个 Copilot 子会话；请核实旧会话已停止后重新派发' });
        process.exitCode = 1;
        return;
      }
      if (nextRun.status === 'starting') {
        await runOperation(root, relative, { type: 'markRunning', taskId, runId: nextRun.id, sessionRef: nextSession });
      } else if (nextRun.status !== 'running') {
        throw new Error(`返工运行 ${nextRun.id} 当前为 ${nextRun.status}，不能由等待中的子会话接手`);
      }
      const resumed = (await currentLedger(root, context)).ledger.tasks.find(item => item.id === taskId)!;
      const brief = resumed.task ? await readFile(await projectPath(root, resumed.task), 'utf8') : '';
      output({ action: 'resume_rework', taskId, previousRunId: runId, runId: nextRun.id, reworkId: rework.id,
        status: resumed.status, taskFile: resumed.task, resultFile: resumed.resultFile, brief,
        nextHint: `按最新返工要求继续；提交时使用 --run-id ${nextRun.id}` });
      return;
    }
    if (latest.status === 'blocked' || latest.status === 'failed') {
      output({ action: 'handoff_blocked', taskId, runId, status: latest.status, reason: latest.diagnostic ?? '任务进入阻塞状态' });
      process.exitCode = 1;
      return;
    }
  }
  output({ action: 'wait_timeout', taskId, runId, reworkId: rework.id, waitedMs: Date.now() - startedAt,
    nextHint: '旧 run 已暂停；主会话登记返工 runtime 后可再次运行 task checkpoint --wait-for-rework' });
  process.exitCode = 1;
}

export async function commandTaskShow(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'task show');
  const taskId = requirePosition(parsed, 0, 'task show', '<taskId>');
  const { ledger } = await currentLedger(root, context);
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  const content = task.task ? await readFile(await projectPath(root, task.task), 'utf8') : await taskBrief(context, context.flow.nodes.find(node => node.id === task.nodeId)!, task as unknown as PlainObject, ledger.title, undefined, nodeInputContext(ledger, task.nodeId));
  output({ task, brief: content });
}

/** 将对应 Agent 的项目配置交给适配器，由宿主目录解析私有选项。 */
export function adapterOptions(context: DesignContext, kind: string): PlainObject {
  const agents = (context.config.agents ?? {}) as PlainObject;
  const configured = agents[kind];
  return configured && typeof configured === 'object' && !Array.isArray(configured) ? { ...configured } : {};
}

function requireDispatchAgent(kind: string | undefined): asserts kind is string {
  if (!kind) throw new Error(`无法确认当前 Agent，请为任务配置具体 execution.agent、配置项目 agents.default，或使用 --agent 指定：${adapterKinds().join('、')}`);
  if (!hasAdapter(kind)) throw new Error(`没有注册 Agent 适配器 ${kind}；可用适配器：${adapterKinds().join('、')}`);
}

export async function commandDispatch(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'dispatch');
  const taskId = requirePosition(parsed, 0, 'dispatch', '<taskId>');
  const relative = await ledgerPath(context);
  const current = await syncNodeStatuses(root, context, relative);
  const pendingTask = current.tasks.find(item => item.id === taskId);
  if (!pendingTask) throw new Error(`任务不存在：${taskId}`);
  await registerActiveTaskProject(root);
  const original = context.flow.nodes.find(item => item.id === pendingTask.nodeId);
  const node = original && activeNode(original,current);
  if (!node) throw new Error(`任务 ${taskId} 关联的流程节点不存在：${pendingTask.nodeId}`);
  try { requireResources(node as FlowNode); assertNodeInputsComplete(current, pendingTask.nodeId); }
  catch (error: any) { throw new Error(`${error.message}；先运行 lm-spec node prompt ${node.id} --design ${context.designId}，收集并保存答案后再派发`); }
  const taskPolicy = original.taskExecutionPolicy as PlainObject | undefined;
  let executionMode = pendingTask.execution?.mode;
  if (pendingTask.execution?.source === 'node-default') {
    const answerRef = typeof taskPolicy?.default === 'string' ? /^answers\.([A-Za-z][A-Za-z0-9_-]*)$/.exec(taskPolicy.default) : null;
    const selected = answerRef ? node.inputAnswers?.[answerRef[1]] : undefined;
    const allowed = Array.isArray(taskPolicy?.allowed) ? taskPolicy.allowed : [];
    if (typeof selected !== 'string' || !allowed.includes(selected)) throw new Error(`节点 ${node.id} 尚未提供有效的默认任务执行方式；运行 lm-spec node prompt ${node.id} 后提交对应输入`);
    executionMode = selected as 'inline' | 'subagent';
  }
  if (hasFlag(parsed.flags, 'manual')) executionMode = 'inline';
  const allowedModes = Array.isArray(taskPolicy?.allowed) ? taskPolicy.allowed : undefined;
  if (executionMode && allowedModes && !allowedModes.includes(executionMode)) throw new Error(`任务 ${taskId} 的执行方式 ${executionMode} 不在节点声明的 allowed 范围内`);
  const inline = executionMode === 'inline';
  const agents = context.config.agents as PlainObject | undefined;
  const kind = selectDispatchAgent(pendingTask, flagValue(parsed.flags, 'agent'), detectHost().host, {
    project: typeof agents?.default === 'string' ? agents.default : undefined,
  });
  // Copilot 的聊天上下文应落在任务仓库；账本仍由下方显式 --cwd 指向 lm-spec 项目。
  const agentWorkspaceRoot = kind === 'copilot'
    ? taskWorkspaceRoot(root, pendingTask.writeScope ?? [])
    : root;
  // Resolve and validate before dispatchIntent. A missing or invalid adapter must not create
  // a starting runtime or turn a still-pending task into blocked.
  if (!inline) requireDispatchAgent(kind);
  const ledger = await runOperation(root, relative, { type: 'dispatchIntent', taskId,
    ...(executionMode ? { executionMode } : {}), ...(!inline ? { agent: kind } : {}) });
  const task = ledger.tasks.find(item => item.id === taskId)!;
  const runId = currentRun(task)?.id;
  const taskRequestPrompt = renderTaskIntentPrompt({
    node: original as unknown as PlainObject,
    designId: context.designId,
    tasks: ledger.tasks as unknown as PlainObject[],
    ...(!inline && runId ? { sourceTaskId: task.id, runId } : {}),
  }).join('\n');
  const briefRelative = task.task ?? path.posix.join(context.designRef, 'briefs', `${taskId}.md`);
  const briefAbsolute = await projectPath(root, briefRelative);
  await mkdir(path.dirname(briefAbsolute), { recursive: true });
  if (!task.task) await writeFile(briefAbsolute, await taskBrief(context, node, task as unknown as PlainObject, ledger.title, runId, nodeInputContext(ledger, task.nodeId)), 'utf8');
  // Copilot 已切到目标仓库，简报和附加资料改用绝对路径确保仍能读取 Portal 下的文件。
  const filePaths = [briefRelative, ...(task.resources ?? []).map(item => path.posix.isAbsolute(item) || path.isAbsolute(item) ? item : path.posix.join(context.designRef, item))];
  const files = filePaths.map(item => path.isAbsolute(item) ? item : path.resolve(root, item));
  const prompt = buildTaskDispatchPrompt({ taskId, briefAbsolute, root, designId: context.designId, runId,
    checkpointPolling: kind === 'copilot', includeResources: task.execution?.mode !== 'subagent', resources: node.resources?.items ?? [], taskRequestPrompt });
  if (inline) {
    await runOperation(root, relative, { type: 'markRunning', taskId, runId, sessionRef: { kind: 'manual', launchedAt: new Date().toISOString(), host: detectHost().host } });
    output({ message: `已标记为内联执行：${taskId}`, taskId, sourceRouteId: task.sourceRouteId ?? null, runId, briefFile: briefRelative, resources:node.resources?.items, note: `主会话按任务说明执行；完成后使用 --run-id ${runId ?? '<运行ID>'} 提交，再由主 Agent review。` });
    return;
  }
  requireDispatchAgent(kind);
  if (!runId) throw new Error(`任务 ${taskId} 缺少本次运行 ID，无法构造 Agent 交接`);
  const selectedAdapter = createAdapter(kind, adapterOptions(context, kind));
  const handoffPrompt = buildSubagentTaskHandoffPrompt({ taskId, root, designId: context.designId, runId, taskRequestPrompt, checkpointPolling: kind === 'copilot' });
  const handoffRequest = task.execution?.mode === 'subagent'
    ? await buildSubagentHandoffRequest({ root, context, task: task as unknown as PlainObject,
      node: node as unknown as PlainObject, taskId, runId, prompt: handoffPrompt, label: task.title, briefFile: briefRelative })
    : undefined;
  if (selectedAdapter.prepareSubagentHandoff && handoffRequest) {
    const handoff = await selectedAdapter.prepareSubagentHandoff(handoffRequest);
    if (handoff) {
      output({ message: `已准备原生子代理任务包：${taskId}`, taskId, sourceRouteId: task.sourceRouteId ?? null, executor: `${kind}-native-subagent`, runId,
        tool: handoff.tool, arguments: handoff.arguments, briefFile: briefRelative, files, ...handoff.metadata, instructions: handoff.instructions });
      return;
    }
  }
  const launch = await startAgentTask({ root, ledgerPath: relative, taskId, runId, kind,
    options: () => adapterOptions(context, kind),
    request: { workspaceRoot: agentWorkspaceRoot, prompt: handoffRequest?.prompt ?? prompt, files: [...new Set([...files, ...(handoffRequest?.files ?? [])])],
      sessionId: taskSession(task)?.sessionId, ...(handoffRequest ? { resourceContext: handoffRequest.resourceContext } : {}) } });
  if (launch.status === 'blocked') {
    output({ message: `任务未启动：${taskId}`, taskId, sourceRouteId: task.sourceRouteId ?? null, reason: launch.reason, briefFile: briefRelative,
      ...(launch.startError ? { note: '任务已记为 blocked；确认宿主可用后 lm-spec task resume 继续，或重新派发。' } : {}) });
    process.exitCode = 1;
    return;
  }
  output({ message: launch.awaitingProgress ? `启动命令已发送，等待 Copilot 子会话首次进度回报：${taskId}` : `已派发：${taskId}`,
    taskId, sourceRouteId: task.sourceRouteId ?? null, runId, executor: kind, briefFile: briefRelative,
    ...(launch.awaitingProgress ? { runtimeStatus: 'starting' } : {}), sessionRef: launch.sessionRef,
    note: launch.awaitingProgress
      ? 'VS Code CLI 已接受启动请求，但 Copilot 子会话尚未回报进度；到达 timeout 仍是未确认状态。请用 task status --full 或 flow wait --timeout-ms 查看，不要误判为运行失败或重复派发。'
      : '启动成功不等于任务完成；等待子 Agent 回写 submit，主 Agent 再用 review 判定 reviewed。' });
}

export async function commandSubmit(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'submit', '<taskId>');
  const context = await resolveDesign(root, parsed, 'submit');
  const relative = await ledgerPath(context);
  const ledger = await readLedger(await projectPath(root, relative));
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  await registerActiveTaskProject(root);
  const runId = flagValue(parsed.flags, 'run-id');
  if (task.attempt === undefined && !runId) throw new Error('submit 需要 --run-id <本次运行 ID>；请从派发结果取得');
  let verdict: Verdict;
  if (flagValue(parsed.flags, 'verdict')) {
    const file = flagValue(parsed.flags, 'verdict')!;
    const raw = await readJsonFile(root, file, '结论文件');
    verdict = { status: raw.status, summary: raw.summary ?? '', reason: raw.reason ?? '', artifacts: raw.artifacts };
  } else {
    verdict = {
      status: requireValue(parsed.flags, 'status', 'submit') as Verdict['status'],
      summary: flagValue(parsed.flags, 'summary') ?? '',
      reason: flagValue(parsed.flags, 'reason') ?? '',
      artifacts: (flagValue(parsed.flags, 'artifact') ?? '').split(',').map(item => item.trim()).filter(Boolean),
    };
  }
  const node = context.flow.nodes.find(item => item.id === task.nodeId)!;
  const declaredOutputs = verdict.status === 'succeeded'
    ? nodeOutputPaths(context, node, { nodeId: node.id, taskId: task.id, attempt: String(taskAttempt(task)), nodeEvidence: evidencePath(context, node.id) }).filter(item => !/\{|\}/.test(item))
    : [];
  const updated = await runOperation(root, relative, { type: 'submit', taskId, runId, attempt: task.attempt, verdict, expectedOutputs: declaredOutputs });
  const current = updated.tasks.find(item => item.id === taskId)!;
  output({ message: `回写结果：${current.status}`, taskId, runId, diagnostic: current.diagnostic ?? null, nextHint: current.status === 'completed' ? `等待主 Agent 执行 lm-spec task review ${taskId} --pass|--rework` : current.diagnostic });
  if (current.status === 'blocked') process.exitCode = 1;
}

export async function commandReview(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'review', '<taskId> --pass|--rework --note "..."');
  const context = await resolveDesign(root, parsed, 'review');
  await registerActiveTaskProject(root);
  const passed = hasFlag(parsed.flags, 'pass');
  if (!passed && !hasFlag(parsed.flags, 'rework')) throw new Error('review 需要 --pass 或 --rework');
  const relative = await ledgerPath(context);
  const ledger = await readLedger(await projectPath(root, relative));
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  const note = requireValue(parsed.flags, 'note', 'review');
  const attempt = taskReworkCount(task) + 1;
  let reworkContent: string | undefined;
  if (!passed) {
    const template = await resolveTemplate(root, context.templatesDir, `${context.flowName}/rework`);
    if (template) {
      reworkContent = renderTemplate(template.content, {
        taskId, taskTitle: String(task.title ?? ''), resultFile: String(task.resultFile ?? ''),
        attempt: String(attempt), reviewNote: note,
        nextResultFile: task.execution ? task.resultFile : taskResultPath(context, taskId, taskAttempt(task) + 1),
      }).text;
    }
  }
  const updated = await runOperation(root, relative, { type: 'review', taskId, passed, actor: flagValue(parsed.flags, 'actor') ?? 'main', note, reworkContent });
  const current = updated.tasks.find(item => item.id === taskId)!;
  if (passed) { const view = await deriveProjectFlowView(root, context, updated); output({ message: `审查通过：${taskId}`, status: current.status, next: view.nextActions }); return; }
  output({ message: `返工要求已追加到任务文档：${taskId}`, taskFile: current.task, reworkId: current.currentRework, status: current.status, nextHint: `执行 lm-spec task rework ${taskId} 交接本轮返工` });
}

export async function commandRework(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'rework', '<taskId> --design <slug>');
  const context = await resolveDesign(root, parsed, 'rework');
  const relative = await ledgerPath(context);
  const ledger = await readLedger(await projectPath(root, relative));
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  await registerActiveTaskProject(root);
  if (task.status !== 'rework_requested') throw new Error(`任务 ${taskId} 当前为 ${task.status}，没有待执行的返工`);
  const { session, kind, taskFile, maxAttempts } = resolveReworkContext(context, task);
  const sessionStopped = hasFlag(parsed.flags, 'session-stopped');
  const previousRun = currentRun(task);
  const copilotRunCanPoll = session?.kind === 'copilot-chat'
    && (!previousRun || ['starting', 'running', 'paused_for_rework'].includes(previousRun.status));
  if (session?.kind === 'copilot-chat' && !sessionStopped && !copilotRunCanPoll) {
    throw new Error(`Copilot 原运行已结束（${previousRun?.status ?? 'unknown'}）；CLI 无法唤醒已结束的聊天。确认子会话已停止后，请运行 lm-spec task rework ${taskId} --session-stopped --design ${context.designId} 启动新窗口`);
  }
  const pollingRequested = hasFlag(parsed.flags, 'polling') || (session?.kind === 'copilot-chat' && !sessionStopped);
  if (hasFlag(parsed.flags, 'polling') && (hasFlag(parsed.flags, 'session-stopped') || session?.kind !== 'copilot-chat')) {
    throw new Error('--polling 仅适用于仍运行的 Copilot 子会话，不能与 --session-stopped 同时使用');
  }
  // 上限必须在创建适配器或启动宿主进程前执行；中控仍负责最终账本校验。
  if (taskAttempt(task) >= maxAttempts) {
    const updated = await runOperation(root, relative, { type: 'reworkIntent', taskId, maxAttempts });
    const current = updated.tasks.find(item => item.id === taskId)!;
    output({ message: `返工已暂停：${taskId}`, status: current.status, reason: current.diagnostic, note: '已达到流程配置的最大迭代次数，未启动宿主进程。' });
    process.exitCode = 1;
    return;
  }
  if (hasFlag(parsed.flags, 'session-stopped')) {
    if (session?.workspaceRoot && reworkWorkspaceMismatch(session.workspaceRoot, root)) {
      const reason = reworkWorkspaceMismatch(session.workspaceRoot, root)!;
      output({ message: `返工未启动：${taskId}`, reason, note: '停止确认只允许在原项目工作区建立新 runtime。' });
      process.exitCode = 1;
      return;
    }
    const selectedKind = flagValue(parsed.flags, 'agent') ?? kind;
    const inline = task.execution?.mode === 'inline' || selectedKind === 'manual';
    if (!inline) requireDispatchAgent(selectedKind);
    const resultFile = flagValue(parsed.flags, 'result') ?? task.resultFile;
    const runId = `run-${randomUUID()}`;
    const reserved = await runOperation(root, relative, { type: 'reworkIntent', taskId, runId, maxAttempts, resultFile,
      startNewSession: true, ...(!inline ? { agent: selectedKind } : {}) });
    const current = reserved.tasks.find(item => item.id === taskId)!;
    if (current.status === 'blocked') {
      output({ message: `返工未启动：${taskId}`, status: current.status, reason: current.diagnostic });
      process.exitCode = 1;
      return;
    }
    if (!current.currentRework) throw new Error(`任务 ${taskId} 已预留返工运行，但账本没有当前返工标识`);
    const prompt = buildNewSessionReworkPrompt({ taskId, reworkId: current.currentRework, runId, root, designId: context.designId,
      taskFile: path.resolve(root, taskFile), resultFile: path.resolve(root, resultFile), checkpointPolling: selectedKind === 'copilot' });
    if (inline) {
      await runOperation(root, relative, { type: 'markRunning', taskId, runId, sessionRef: { kind: 'manual', launchedAt: new Date().toISOString(), host: detectHost().host } });
      output({ message: `返工已交当前主会话执行：${taskId}`, taskId, runId, resultFile, taskFile, reworkId: current.currentRework, instructions: prompt });
      return;
    }

    const flowNode = context.flow.nodes.find(item => item.id === current.nodeId);
    if (!flowNode) throw new Error(`任务 ${taskId} 的流程节点不存在：${current.nodeId}`);
    const node = activeNode(flowNode, reserved);
    const adapter = createAdapter(selectedKind, adapterOptions(context, selectedKind));
    if (current.execution?.mode === 'subagent' && adapter.prepareSubagentHandoff) {
      const handoffRequest = await buildSubagentHandoffRequest({ root, context,
        task: current as unknown as PlainObject, node: node as unknown as PlainObject,
        taskId, runId, prompt, label: current.title, briefFile: taskFile });
      const handoff = await adapter.prepareSubagentHandoff(handoffRequest);
      if (handoff) {
        output({ message: `返工已准备新子代理：${taskId}`, taskId, runId, reworkId: current.currentRework,
          taskFile, tool: handoff.tool, arguments: handoff.arguments, ...handoff.metadata, instructions: handoff.instructions });
        return;
      }
    }
    const files = [taskFile, ...(current.resources ?? [])].map(file => path.isAbsolute(file) ? file : path.resolve(root, file));
    const launch = await startAgentTask({ root, ledgerPath: relative, taskId, runId, kind: selectedKind,
      options: () => adapterOptions(context, selectedKind),
      request: { workspaceRoot: root, prompt, files: [...new Set(files)] } });
    if (launch.status === 'blocked') {
      output({ message: `返工新会话未启动：${taskId}`, reason: launch.reason, taskId, runId, taskFile, reworkId: current.currentRework });
      process.exitCode = 1;
      return;
    }
    output({ message: launch.awaitingProgress ? `返工启动命令已发送，等待 Copilot 子会话首次进度回报：${taskId}` : `返工已在新会话启动：${taskId}`,
      taskId, runId, resultFile, taskFile, reworkId: current.currentRework,
      ...(launch.awaitingProgress ? { runtimeStatus: 'starting', note: 'CLI 送达不证明子会话已开始执行；超时后保持未确认，不要重复派发。' } : {}),
      sessionRef: launch.sessionRef });
    return;
  }
  if (kind === 'manual') {
    const manualResult = flagValue(parsed.flags, 'result') ?? (task.execution ? task.resultFile : taskResultPath(context, taskId, taskAttempt(task) + 1));
    if (task.attempt !== undefined) {
      const updated = await runOperation(root, relative, { type: 'rework', taskId, maxAttempts, resumeConfirmed: true, resultFile: manualResult });
      const current = updated.tasks.find(item => item.id === taskId)!;
      if (current.status === 'blocked') { output({ message: `返工已暂停：${taskId}`, reason: current.diagnostic }); process.exitCode = 1; return; }
      await runOperation(root, relative, { type: 'markRunning', taskId, sessionRef: taskSession(current)! });
      output({ message: `返工已交主会话执行：${taskId}`, attempt: taskAttempt(current), resultFile: current.resultFile, taskFile, reworkId: current.currentRework, note: `按任务文档中的当前返工要求修订后重新 submit。` });
      return;
    }
    const runId = `run-${randomUUID()}`;
    const updated = await runOperation(root, relative, { type: 'reworkIntent', taskId, runId, maxAttempts, resultFile: manualResult });
    const current = updated.tasks.find(item => item.id === taskId)!;
    if (current.status === 'blocked') { output({ message: `返工已暂停：${taskId}`, reason: current.diagnostic }); process.exitCode = 1; return; }
    await runOperation(root, relative, { type: 'markRunning', taskId, runId, sessionRef: taskSession(current)! });
    output({ message: `返工已交主会话执行：${taskId}`, runId, resultFile: current.resultFile, taskFile, reworkId: current.currentRework, note: `按任务文档中的当前返工要求修订后使用 --run-id ${runId} 重新 submit。` });
    return;
  }
  if (!session) {
    await runOperation(root, relative, { type: 'block', taskId, reason: '原任务没有会话记录，无法确认应续接哪个会话' });
    output({ message: `返工已暂停：${taskId}`, reason: '原任务没有会话记录，无法确认应续接哪个会话', note: 'CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  if (!['copilot-chat', 'dsh-headless', 'dsh-subagent', 'codex-exec'].includes(session.kind)
    || (!session.sessionId?.trim() && !(pollingRequested && session.kind === 'copilot-chat'))) {
    const reason = `原任务会话 ${session.kind || '未知'} 没有可核验的会话 ID，无法确认续接目标`;
    await runOperation(root, relative, { type: 'block', taskId, reason });
    output({ message: `返工已暂停：${taskId}`, reason, options: ['回到原宿主会话人工处理返工'], note: 'CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  if (typeof session.workspaceRoot !== 'string' || !session.workspaceRoot.trim()) {
    const reason = `原任务会话 ${session.kind} 没有记录工作区，无法安全恢复`;
    await runOperation(root, relative, { type: 'block', taskId, reason });
    output({ message: `返工已暂停：${taskId}`, reason, options: ['回到原宿主会话人工处理返工'], note: 'CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  const workspaceMismatch = reworkWorkspaceMismatch(session.workspaceRoot, root);
  if (workspaceMismatch) {
    await runOperation(root, relative, { type: 'block', taskId, reason: workspaceMismatch });
    output({ message: `返工已暂停：${taskId}`, reason: workspaceMismatch, options: ['切换到原项目工作区恢复会话', '确认原会话无法续接后人工处理'], note: 'CLI 不会在当前项目或其他目录启动新会话替代。' });
    process.exitCode = 1;
    return;
  }
  if (task.attempt !== undefined) {
    const reason = '旧版外部任务账本没有可预留的 runId 记录；为避免恢复后结果无法对应账本，本次 CLI 不会启动宿主进程';
    await runOperation(root, relative, { type: 'block', taskId, reason });
    output({ message: `返工已暂停：${taskId}`, reason, options: ['在原宿主会话中人工完成返工'], note: 'CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  let adapter: ReturnType<typeof createAdapter>;
  try { adapter = createAdapter(kind, adapterOptions(context, kind)); } catch (error: any) { await runOperation(root, relative, { type: 'block', taskId, reason: `适配器不可用：${error.message}` }); throw error; }
  if (session.kind === 'dsh-subagent' || session.kind === 'copilot-chat') {
    const resultFile = flagValue(parsed.flags, 'result') ?? task.resultFile;
    const runId = `run-${randomUUID()}`;
    if (!task.currentRework) throw new Error(`任务 ${taskId} 没有当前返工标识，无法续接返工`);
    const prompt = buildNewSessionReworkPrompt({ taskId, reworkId: task.currentRework, runId, root,
      designId: context.designId, taskFile: path.resolve(root, taskFile), resultFile: path.resolve(root, resultFile), checkpointPolling: kind === 'copilot' });
    const reserved = await runOperation(root, relative, { type: 'reworkIntent', taskId, runId, maxAttempts, resultFile });
    const reservedTask = reserved.tasks.find(item => item.id === taskId)!;
    if (reservedTask.status === 'blocked') {
      output({ message: `返工未发送：${taskId}`, status: reservedTask.status, reason: reservedTask.diagnostic });
      process.exitCode = 1;
      return;
    }
    if (pollingRequested) {
      output({ message: `返工已登记，等待 ${session.kind === 'copilot-chat' ? 'Copilot 子窗口' : 'DSH 子代理'} 从账本接手：${taskId}`, taskId, runId,
        reworkId: reservedTask.currentRework, taskFile, resultFile, notification: { mode: 'checkpoint-polling', status: 'waiting-for-child',
          note: '原会话的 task checkpoint --wait-for-rework 会读取新 runtime，核对 Agent 类型和工作区后标记 running 并返回最新简报。' },
        note: `新 runId 已写入账本：${runId}；不用调用宿主消息工具。` });
      return;
    }
    const prepared = await adapter.prepareSubagentMessage?.({
      workspaceRoot: root,
      session: { kind: session.kind, id: session.sessionId, workspaceRoot: session.workspaceRoot },
      ...(session.kind === 'copilot-chat' ? { delivery: 'queue' as const } : {}),
      message: prompt,
    });
    if (!prepared) {
      const reason = `${session.kind === 'copilot-chat' ? 'Copilot' : 'DSH'} 适配器无法为已记录的子代理会话准备消息；返工运行保持 starting，未伪报已续接`;
      await runOperation(root, relative, { type: 'block', taskId, reason });
      output({ message: `返工未发送：${taskId}`, status: 'blocked', reason, runId });
      process.exitCode = 1;
      return;
    }
    output({ message: `返工通知已准备发送给原 ${session.kind === 'copilot-chat' ? 'Copilot' : 'DSH'} 子代理：${taskId}`, taskId, runId,
      reworkId: reservedTask.currentRework, taskFile, resultFile, tool: prepared.tool, arguments: prepared.arguments,
      deliveryStatus: 'awaiting-agent-ack',
      note: `send_message 接受只代表消息进入收件箱；子代理需执行 task progress ${taskId} --run-id ${runId} 确认后，账本才将新 runtime 标记为 running。` });
    return;
  }
  if (!adapter.supports('resume')) {
    await runOperation(root, relative, { type: 'block', taskId, reason: `${kind} 不支持续接原会话，需人工决定` });
    output({ message: `返工已暂停：${taskId}`, reason: `${kind} 当前无法确认续接原会话`, options: ['人工在原会话中处理返工'], note: 'CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  const resultFile = flagValue(parsed.flags, 'result') ?? (task.execution ? task.resultFile : taskResultPath(context, taskId, taskAttempt(task) + 1));
  const runId = `run-${randomUUID()}`;
  if (!task.currentRework) throw new Error(`任务 ${taskId} 没有当前返工标识，无法续接返工`);
  const prompt = buildResumeReworkPrompt({ taskId, reworkId: task.currentRework, runId, root: session.workspaceRoot,
    designId: context.designId, taskFile: path.resolve(root, taskFile), resultFile });
  const reserved = await runOperation(root, relative, { type: 'reworkIntent', taskId, runId, maxAttempts, resultFile });
  const reservedTask = reserved.tasks.find(item => item.id === taskId)!;
  if (reservedTask.status === 'blocked') {
    output({ message: `返工未启动：${taskId}`, status: reservedTask.status, reason: reservedTask.diagnostic, note: '中控未登记有效运行，不会启动宿主进程。' });
    process.exitCode = 1;
    return;
  }
  const resume = await resumeOriginalSession(adapter, prompt, session, runId, root);
  if (!resume.confirmed) {
    const reason = resume.reason;
    await runOperation(root, relative, { type: 'block', taskId, reason });
    output({ message: `返工已暂停：${taskId}`, reason, runId, note: '该运行已记入账本并阻塞；原会话未确认，CLI 不会新建会话替代。' });
    process.exitCode = 1;
    return;
  }
  const current = reservedTask;
  await runOperation(root, relative, { type: 'markRunning', taskId, runId, sessionRef: taskSession(current)! });
  output({ message: `返工已续接：${taskId}`, runId, resultFile: current.resultFile, taskFile, reworkId: current.currentRework });
}

/** 阻塞任务在补齐条件后回到 running；不重发已执行过、可能带副作用的任务。 */
export async function commandResume(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'resume', '<taskId> --note "补齐了什么"');
  const context = await resolveDesign(root, parsed, 'resume');
  const relative = await ledgerPath(context);
  const ledger = await readLedger(await projectPath(root, relative));
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  if (task.status !== 'blocked') throw new Error(`任务 ${taskId} 当前为 ${task.status}，只有 blocked 任务可以恢复`);
  const note = requireValue(parsed.flags, 'note', 'resume');
  const session = taskSession(task);
  if (!session) throw new Error(`任务 ${taskId} 没有会话记录，无法确认原执行者；请改用 lm-spec task review ${taskId} --rework 或重新建任务`);
  const updated = await runOperation(root, relative, { type: 'markRunning', taskId, sessionRef: session });
  const current = updated.tasks.find(item => item.id === taskId)!;
  output({ message: `已恢复执行：${taskId}`, runId: currentRun(current)?.id, status: current.status, resultFile: current.resultFile, previousDiagnostic: task.diagnostic ?? null, resumeNote: note, nextHint: '阻塞原因消除后按原 resultFile 执行 submit；不要改写历史迭代文件。' });
}

export async function commandGuide(root: string, parsed: ParsedArgs): Promise<void> {
  const action = parsed.positional[0];
  if (!['preview', 'apply'].includes(action)) throw new Error('guide 需要 preview 或 apply');
  const input = {
    target: flagValue(parsed.flags, 'target'),
    content: flagValue(parsed.flags, 'file') ? await readFile(await projectPath(root, flagValue(parsed.flags, 'file')!), 'utf8') : flagValue(parsed.flags, 'content'),
  };
  const stateFile = path.join(root, '.spec', 'guide-preview.json');
  if (action === 'preview') {
    const preview = await previewGuide(root, input);
    await writeFile(stateFile, JSON.stringify(preview, null, 2), 'utf8');
    output({ message: '项目指南变更预览；确认后执行 lm-spec guide apply', ...preview });
    return;
  }
  const preview = JSON.parse(await readFile(stateFile, 'utf8')) as GuidePreview;
  const selected = await resolveDesign(root,parsed,'guide apply').catch(error=>{
    if (!flagValue(parsed.flags,'design') && error.message.includes('找不到任何需求')) return undefined;
    throw error;
  });
  if (selected) {
    const context = selected;
    const {ledger} = await currentLedger(root,context);
    const guide=ledger.nodes.find(n=>n.action===ACTION_IDS.guideSync);
    if (guide) {
      if (guide.status!=='ready') throw Error('项目地图尚未确认或节点未就绪');
      assertNodeInputsComplete(ledger,guide.id);
    }
  }
  const applied = await applyGuide(root, preview, true);
  // 只有写入流程 guide.sync action 声明的输出时才推进节点；能力/术语文档可先更新，README 作为入口最后更新。
  const advanced: string[] = [];
  let advanceNote: string | undefined;
  try {
    const context = await resolveDesign(root, parsed, 'guide apply');
    await advanceGuideSyncActions(root, context, applied.target, advanced);
    if (!advanced.length) advanceNote = '项目指南已写入；当前目标不是流程 guide.sync action 声明的输出，流程状态未变化';
  } catch (error) {
    // 没有需求上下文时只写项目指南；其余失败要提示，避免流程静默卡住。
    advanceNote = `项目指南已写入，但未能推进流程节点：${error instanceof Error ? error.message : String(error)}`;
  }
  output({ ...applied, ...(advanced.length ? { advancedNodes: advanced } : {}), ...(advanceNote ? { note: advanceNote } : {}) });
}

export async function commandCheck(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'check', 0);
  const relative = await ledgerPath(context);
  let ledger: Ledger;
  const findings: { level: 'error' | 'warn'; code: string; message: string }[] = [];
  try { ledger = await syncNodeStatuses(root, context, relative); }
  catch (error: any) { output({ passed: false, findings: [{ level: 'error', code: 'L01', message: error.message }] }); process.exitCode = 1; return; }
  const absoluteLedger = await projectPath(root, relative);
  try { await readLedger(absoluteLedger); } catch (error: any) { findings.push({ level: 'error', code: 'L01', message: error.message }); ledger = { ...ledger, tasks: [], nodes: [] }; }

  const view = await deriveProjectFlowView(root, context, ledger);
  if (!ledger.tasks.length && !view.nodes.some(node => ['confirmed', 'waiting'].includes(node.status))) findings.push({ level: 'error', code: 'L02', message: '账本中没有任何任务记录，流程尚未执行' });
  for (const node of view.nodes) {
    if (node.status === 'running') findings.push({ level: 'error', code: 'L02', message: `节点 ${node.name} 仍有 running 任务未回写结论；中断后需先核对结果文件与宿主会话，不自动重发` });
    else if (['blocked', 'failed'].includes(node.status)) findings.push({ level: 'error', code: 'L02', message: `节点 ${node.name} 处于 ${node.status}${node.tasks.find(task => task.diagnostic)?.diagnostic ? `：${node.tasks.find(task => task.diagnostic)!.diagnostic}` : ''}` });
    else if (node.type === 'human' && ['pending', 'ready', 'rejected'].includes(node.status)) findings.push({ level: 'error', code: 'L02', message: `确认节点 ${node.name} 尚未确认（${node.status}）` });
    else if (node.type !== 'human' && ['pending', 'ready'].includes(node.status)) findings.push({ level: 'error', code: 'L02', message: `节点 ${node.name} 尚无结果（${node.status}）` });
  }

  for (const task of ledger.tasks) {
    if (!['completed', 'reviewed'].includes(task.status)) continue;
    const absolute = await projectPath(root, task.resultFile);
    let text = '';
    try { text = await readFile(absolute, 'utf8'); } catch { findings.push({ level: 'error', code: 'L03', message: `任务 ${task.id} 的结果文件缺失：${task.resultFile}` }); continue; }
    if (!text.trim()) findings.push({ level: 'error', code: 'L03', message: `任务 ${task.id} 的结果文件为空：${task.resultFile}` });
    if (!task.verdict || !['succeeded', 'blocked', 'failed'].includes(task.verdict.status)) findings.push({ level: 'error', code: 'L10', message: `任务 ${task.id} 缺少有效结构化结论` });
    for (const dependency of task.dependsOn) {
      const prior = ledger.tasks.find(item => item.id === dependency);
      if (!prior) findings.push({ level: 'error', code: 'L04', message: `任务 ${task.id} 依赖 ${dependency} 不存在` });
      else if (prior.status !== 'reviewed') findings.push({ level: 'error', code: 'L04', message: `任务 ${task.id} 的前置 ${dependency} 为 ${prior.status}，尚未 reviewed` });
    }
    for (const artifact of task.verdict?.artifacts ?? []) {
      try { await projectPath(root, artifact); await readFile(await projectPath(root, artifact), 'utf8'); }
      catch { findings.push({ level: 'warn', code: 'L10', message: `任务 ${task.id} 结论声明的产出无法读取：${artifact}` }); }
    }
  }

  for (const node of view.nodes.filter(item => item.type === 'human')) {
    if (node.status === 'waiting') findings.push({ level: 'error', code: 'L05', message: `确认节点 ${node.name} 尚未有结论` });
    if (['ready', 'running', 'pending'].includes(node.status) && ledger.tasks.some(task => task.nodeId === node.dependsOn[0] && task.status === 'reviewed')) findings.push({ level: 'warn', code: 'L05', message: `确认节点 ${node.name} 需要人工确认` });
    if (['confirmed', 'rejected'].includes(node.status)) {
      const recorded = ledger.nodes.find(item => item.id === node.id);
      if (!recorded?.decisionNote) findings.push({ level: 'warn', code: 'L05', message: `确认节点 ${node.name} 已判为 ${node.status}，但账本没有留确认理由，无法回溯依据` });
      else if (!recorded.decidedBy) findings.push({ level: 'warn', code: 'L05', message: `确认节点 ${node.name} 有确认理由但未记录确认人，无法回溯是谁放行` });
    }
  }

  await checkDeclaredOutputs(root, context, ledger, findings);

  for (const node of context.flow.nodes) {
    for (const mcp of mcpDeclarations(node)) {
      if (mcp.required && ledger.tasks.some(task => task.nodeId === node.id && task.status === 'blocked' && task.diagnostic?.includes('MCP'))) findings.push({ level: 'warn', code: 'L06', message: `节点 ${node.id} 的必需 MCP ${mcp.server} 在执行中缺失` });
    }
    // sources 声明了必填记录字段时，逐条核对已完成任务的结果文件是否出现这些字段名。
    const requiredSources = (node.sources ?? []).filter((source: PlainObject) => source.required && Array.isArray(source.record) && source.record.length);
    if (requiredSources.length) {
      const finished = ledger.tasks.filter(task => task.nodeId === node.id && ['completed', 'reviewed'].includes(task.status));
      for (const task of finished) {
        let text: string;
        try { text = await readFile(await projectPath(root, task.resultFile), 'utf8'); }
        catch { continue; } // 结果文件缺失由 L03 报告，这里不重复。
        for (const source of requiredSources) {
          const missing = source.record.filter((field: string) => !text.includes(String(field)));
          if (missing.length) findings.push({ level: 'warn', code: 'L12', message: `任务 ${task.id} 的 ${source.kind} 来源缺少记录字段：${missing.join('、')}` });
        }
      }
    }
    if (node.batches?.length && ledger.tasks.filter(task => task.nodeId === node.id && task.status === 'running').length > 1) findings.push({ level: 'warn', code: 'L11', message: `节点 ${node.id} 存在多个 running 任务，请核对是否在已确认的并行批次内` });
    if (node.mergeChecks?.length && ledger.tasks.some(task => task.nodeId === node.id && task.status === 'reviewed')) findings.push({ level: 'warn', code: 'L13', message: `节点 ${node.id} 声明了合流检查项，请确认每个批次结束后均有记录` });
  }

  const passed = !findings.some(finding => finding.level === 'error');
  if (hasFlag(parsed.flags, 'report') && flagValue(parsed.flags, 'report') === 'md') {
    output([`# lm-spec task check：${context.designId}`, '', `- 结论：${passed ? '通过' : '不通过'}`, `- 流程状态：${view.flowStatus}`, '', ...findings.map(finding => `- [${finding.level}] ${finding.code} ${finding.message}`)].join('\n'));
  } else {
    output({ designId: context.designId, flowStatus: view.flowStatus, passed, findings });
  }
  if (!passed) process.exitCode = 1;
}

/**
 * 清除 lm-spec init 生成的文件和内容：项目 .spec、AGENTS.md 标记段、项目外公共技能。
 * 默认只预览，加 --yes 才执行；删 .spec 时若含 .gitnexus 索引一并注销 GitNexus 注册表。
 */
/** 预览展示用：去掉 baseline/content，避免把整篇 AGENTS.md 原文打印到终端。 */
export function describeCleanPreview(preview: CleanPreview): Omit<CleanPreview, 'agentsMd'> & { agentsMd: { path: string; action: string; note: string } } {
  const { agentsMd, ...rest } = preview;
  return { ...rest, agentsMd: { path: agentsMd.path, action: agentsMd.action, note: agentsMd.note } };
}

export async function commandClean(root: string, parsed: ParsedArgs): Promise<void> {
  const preview: CleanPreview = await previewClean(root, { keepShared: hasFlag(parsed.flags, 'keep-shared') });
  if (preview.empty) { output({ message: '没有可清除内容', plan: describeCleanPreview(preview) }); return; }
  if (hasFlag(parsed.flags, 'preview')) { output({ message: '以下为拟清除内容，去掉 --preview 即执行删除。公共技能位于用户目录，删除会影响本机所有 lm-spec 项目。', plan: describeCleanPreview(preview) }); return; }
  const result = await applyClean(root, preview);
  output({ message: '清理完成', ...result });
}

/**
 * 归档：计算归档目标路径并展示计划，首版不自动移动文件。
 */
export async function commandArchive(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'archive', 0);
  const archive = context.config.output.archive;
  if (!archive?.enabled) { output({ message: '归档未启用', hint: '在 .spec/config.yaml 设置 output.archive.enabled: true 后重试' }); return; }
  const { ledger } = await currentLedger(root, context);
  const view = await deriveProjectFlowView(root, context, ledger);
  if (view.flowStatus !== 'completed') { output({ message: '流程未完成，不能归档', flowStatus: view.flowStatus, pending: view.nodes.filter(node => !['reviewed', 'confirmed'].includes(node.status)).map(node => node.name) }); process.exitCode = 1; return; }
  const variables = { ...nodeVariables(context), date: new Date().toISOString().slice(0, 10), slug: context.designId, designsDir: context.designsDir };
  const target = expandPlaceholders(archive.dir ?? '{designsDir}/archive/{date}-{slug}', variables, 'output.archive.dir');
  output({ message: '归档目标已计算', target, note: '首版仅计算目标路径并展示计划，不自动移动文件；确认后再执行移动，避免误删需求过程记录。' });
}

/**
 * 查看模板：列出可用模板及其来源，或输出指定模板骨架。
 * 证据与项目地图这类文档不由 dispatch 生成骨架，用这条命令按需取得。
 */
export async function commandTemplate(root: string, parsed: ParsedArgs): Promise<void> {
  const base = await loadProjectContext(root);
  const name = parsed.positional[0];
  if (!name) {
    const items = [];
    for (const item of await listTemplateNames(root, base.templatesDir)) {
      const resolved = await resolveTemplate(root, base.templatesDir, item);
      items.push({ name: item, source: resolved?.source ?? '缺失' });
    }
    output({ templatesDir: base.templatesDir, templates: items, note: `模板 ID 可带流程目录；在 ${base.templatesDir}/<模板ID>.md 放置文件即可新增或覆盖` });
    return;
  }
  const resolved = await resolveTemplate(root, base.templatesDir, name);
  if (!resolved) throw new Error(`模板 ${name} 不存在；可用模板：${(await listTemplateNames(root, base.templatesDir)).join('、')}`);
  const provided: PlainObject = {};
  for (const pair of flagValue(parsed.flags, 'var')?.split(',') ?? []) {
    const index = pair.indexOf('=');
    if (index > 0) provided[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
  const rendered = renderTemplate(resolved.content, { ...base.variables, templatesDir: base.templatesDir, date: today(), ...provided });
  // 取骨架时直接输出 Markdown，便于重定向到目标文件；元信息走 stderr。
  if (hasFlag(parsed.flags, 'json')) output({ name, source: resolved.source, unresolved: rendered.unresolved, content: rendered.text });
  else {
    process.stderr.write(`模板 ${name} 来源：${resolved.source}${rendered.unresolved.length ? `；未替换占位符 ${rendered.unresolved.join('、')}` : ''}\n`);
    process.stdout.write(rendered.text);
  }
}

/**
 * 交互式保存技能与 MCP 的写入位置，或沿用已有配置。
 * 只改 .spec/user.yaml，不安装技能、不写宿主配置；后续命令读取这些默认值执行。
 */
