import { randomUUID } from 'node:crypto';
import type { FlowNode, Ledger, NodeResult } from '../../storage/ledger/types.js';
import { activeNode } from '../../nodes/shared/conditions.js';
import { resolveSubagentResources } from '../../resources/handoff.ts';
import type { DesignContext } from '../../documents/design/context.js';
import { nodeOutputPaths } from '../../nodes/shared/outputs.js';
import { buildNodePrompt } from '../../prompts/node-input.js';
import { runOperation } from '../../runtime/client.js';
import { currentLedger, output, requirePosition, resolveDesign, syncNodeStatuses } from '../shared.js';
import { deriveProjectFlowView } from '../../orchestration/flow-sync.js';
import { flagValue, hasFlag, type ParsedArgs } from '../args.js';
import { createAdapter, detectHost } from '../../adapters/index.js';

function submission(context: DesignContext, ledger: Ledger) {
  return { revision: ledger.revision, files: {} };
}

/** Return the complete internal node context and any user-facing presentation override. */
export async function commandNodePrompt(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node prompt');
  const { ledger } = await currentLedger(root, context);
  const view = await deriveProjectFlowView(root, context, ledger);
  let nodeId: string;
  if (hasFlag(parsed.flags, 'next')) {
    if (parsed.positional.length) throw new Error('node prompt --next 不接受节点名称；请去掉节点参数');
    const candidates = view.nodes.filter(node => node.status === 'ready' || node.status === 'waiting');
    if (candidates.length !== 1) {
      const ids = candidates.map(node => node.id);
      throw new Error(ids.length
        ? `当前有多个可处理节点：${ids.join('、')}；请指定 lm-spec node prompt <节点>`
        : '当前没有可生成输入卡的 ready 或 waiting 节点');
    }
    nodeId = candidates[0].id;
  } else nodeId = requirePosition(parsed, 0, 'node prompt', '<node> [--design <slug>]');
  const definition = context.flow.nodes.find((node) => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  const nodeView = view.nodes.find((node) => node.id === nodeId);
  const expected = definition.type === 'human' ? 'waiting' : 'ready';
  if (
    nodeView?.status !== expected &&
    !['blocked', 'failed'].includes(nodeView?.status ?? '')
  )
    throw new Error(
      `节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}；生成输入要求节点处于 ${expected} 状态`
    );
  if (definition.taskExecution === true && !nodeView?.tasks.length)
    throw new Error(`节点 ${nodeId} 尚无归属任务，等待任务拆分节点登记 task`);
  const detected = detectHost();
  const adapterKind = detected.host === 'vscode-agent' ? 'copilot' : detected.host === 'unknown' ? undefined : detected.host;
  const interactionCapability = adapterKind ? createAdapter(adapterKind).userInteraction : undefined;
  output(buildNodePrompt(context, ledger, definition, interactionCapability));
}

/** Persist answers collected by the host's native question UI or conversational fallback. */
export async function commandNodeInput(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node input');
  const nodeId = requirePosition(parsed, 0, 'node input', '<node> --answers-json <JSON> [--design <slug>]');
  const definition = context.flow.nodes.find((node) => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  const raw = parsed.flags['answers-json'];
  if (typeof raw !== 'string') throw new Error('node input 需要 --answers-json <JSON 对象>');
  let answers: unknown;
  try {
    answers = JSON.parse(raw);
  } catch {
    throw new Error('--answers-json 不是有效 JSON');
  }
  if (!answers || typeof answers !== 'object' || Array.isArray(answers))
    throw new Error('--answers-json 必须是 JSON 对象');
  const { relative, ledger } = await currentLedger(root, context);
  const updated = await runOperation(root, relative, {
    type: 'setNodeInputs',
    nodeId,
    submission: submission(context, ledger),
    answers: answers as Record<string, unknown>,
  });
  const recorded = updated.nodes.find((n) => n.id === nodeId)!;
  const effective = activeNode(recorded, updated);
  const updatedView = await deriveProjectFlowView(root, context, updated);
  const previousView = await deriveProjectFlowView(root, context, ledger);
  const nextActionsChanged = JSON.stringify(previousView.nextActions) !== JSON.stringify(updatedView.nextActions);
  const full = hasFlag(parsed.flags, 'full');
  let promptNodeId: string | undefined;
  let promptCandidates: string[] | undefined;
  if (hasFlag(parsed.flags, 'prompt')) {
    const current = updatedView.nodes.find((node) => node.id === nodeId);
    if (current && ['ready', 'waiting'].includes(current.status)) {
      promptNodeId = nodeId;
    } else {
      const candidates = updatedView.nodes.filter((node) => node.id !== nodeId && ['ready', 'waiting'].includes(node.status));
      if (candidates.length === 1) promptNodeId = candidates[0].id;
      else promptCandidates = candidates.map((node) => node.id);
    }
  }
  const promptDefinition = promptNodeId ? context.flow.nodes.find((node) => node.id === promptNodeId) : undefined;
  const promptLedgerNode = promptDefinition ? activeNode(promptDefinition, updated) : undefined;
  output({
    status: recorded.status,
    missingResources: effective.missingResources,
    flowStatus: updatedView.flowStatus,
    answerKeys: Object.keys(recorded.inputAnswers ?? {}),
    nextActionsChanged,
    ...(full || nextActionsChanged ? { next: updatedView.nextActions } : {}),
    message: `节点用户输入已保存：${nodeId}`,
    ...(full ? { answers: recorded.inputAnswers ?? {} } : {}),
    ...(hasFlag(parsed.flags, 'prompt') ? {
      ...(promptDefinition && promptLedgerNode ? {
        promptNode: promptNodeId,
        prompt: buildNodePrompt(context, updated, promptLedgerNode),
      } : { promptCandidates }),
    } : {}),
  });
}

function parseNodeResult(parsed: ParsedArgs, command: 'node report' | 'node complete'): NodeResult {
  const raw = parsed.flags['result-json'];
  if (typeof raw !== 'string') throw new Error(`${command} 需要 --result-json <JSON 对象>`);
  let result: unknown;
  try { result = JSON.parse(raw); }
  catch { throw new Error('--result-json 不是有效 JSON'); }
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new Error('--result-json 需要 JSON 对象');
  return result as NodeResult;
}

/** Mark a subagent code-check as in flight so a parent can wait for its report. */
export async function commandNodeStart(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'node start');
  const nodeId = requirePosition(parsed, 0, 'node start', '<code-check-node> [--design <slug>]');
  const definition = context.flow.nodes.find(node => node.id === nodeId);
  if (!definition || definition.type !== 'code-check' || (definition.execution as Record<string, unknown> | undefined)?.mode !== 'subagent')
    throw new Error(`节点 ${nodeId} 不是 execution.mode=subagent 的 code-check 节点`);
  const { relative, ledger } = await currentLedger(root, context);
  const view = (await deriveProjectFlowView(root, context, ledger)).nodes.find(node => node.id === nodeId);
  if (view?.status !== 'ready') throw new Error(`节点 ${nodeId} 当前为 ${view?.status ?? 'pending'}，只有 ready 节点可以 start`);
  const runId = randomUUID();
  const recorded = ledger.nodes.find(node => node.id === nodeId);
  const effective = activeNode({ ...recorded, ...definition }, ledger);
  const prompt = buildNodePrompt(context, ledger, effective);
  const resolvedResources = await resolveSubagentResources({
    root,
    config: context.config as unknown as Record<string, unknown>,
    node: effective,
  });
  const detected = detectHost();
  const adapterKind = detected.host === 'vscode-agent' ? 'copilot' : detected.host === 'unknown' ? undefined : detected.host;
  const configuredAgent = adapterKind ? (context.config.agents as Record<string, unknown> | undefined)?.[adapterKind] : undefined;
  const adapterOptions = configuredAgent && typeof configuredAgent === 'object' && !Array.isArray(configuredAgent)
    ? configuredAgent as Record<string, unknown> : {};
  const adapter = adapterKind ? createAdapter(adapterKind, adapterOptions) : undefined;
  const handoff = adapter?.prepareSubagentHandoff
    ? await adapter.prepareSubagentHandoff({
      workspaceRoot: root,
      prompt,
      nodeId,
      designId: context.designId,
      runId,
      label: String(definition.name ?? nodeId),
      brief: prompt,
      files: resolvedResources.files,
      resourceContext: resolvedResources.resourceContext,
    })
    : null;
  // Prepare the host packet before the ledger marks the node as running.
  const updated = await runOperation(root, relative, { type: 'startNode', nodeId, runId });
  if (adapterKind === 'copilot' && adapter) {
    let launch: Awaited<ReturnType<typeof adapter.start>>;
    try {
      const reportPrompt = [prompt,
        '## 检查结果回报',
        `完成后运行 \`lm-spec --cwd "${root}" node report ${nodeId} --run-id ${runId} --result-json '{"status":"passed","summary":"审查完成"}'\`。`,
        '发现问题时把 status 改为 failed 并列出受影响任务；无法完成时改为 blocked 并说明原因。不要运行 node complete，最终节点结论由主会话核对后提交。',
      ].join('\n\n');
      launch = await adapter.start({ workspaceRoot: root, prompt: reportPrompt, files: resolvedResources.files,
        resourceContext: resolvedResources.resourceContext });
    } catch (error) {
      const reason = `Copilot 子窗口启动失败：${error instanceof Error ? error.message : String(error)}`;
      await runOperation(root, relative, { type: 'abortNode', nodeId, runId, reason, sessionStopped: true });
      output({ message: `子代理检查节点启动失败：${nodeId}`, nodeId, runId, status: 'blocked', reason });
      process.exitCode = 1;
      return;
    }
    if (launch.status !== 'started') {
      const reason = launch.reason ?? 'VS Code CLI 未启动 Copilot 子窗口';
      await runOperation(root, relative, { type: 'abortNode', nodeId, runId, reason, sessionStopped: true });
      output({ message: `子代理检查节点启动失败：${nodeId}`, nodeId, runId, status: 'blocked', reason });
      process.exitCode = 1;
      return;
    }
    output({ message: `Copilot 子窗口已启动：${nodeId}`, nodeId, runId, status: 'running', executor: 'copilot-chat-window',
      sessionRef: launch.session, files: resolvedResources.files,
      note: `Copilot CLI 不返回稳定的 session URI；子窗口完成后写入 node report，主会话核对后运行 node complete。` });
    return;
  }
  output({
    message: `子代理检查节点已启动：${nodeId}`, nodeId, runId,
    status: updated.nodes.find(node => node.id === nodeId)?.status,
    ...(handoff ? {
      executor: `${adapterKind}-native-subagent`,
      tool: handoff.tool,
      arguments: handoff.arguments,
      ...handoff.metadata,
      instructions: handoff.instructions,
    } : {
      handoff: null,
      childPrompt: prompt,
      instructions: `将 nodeId=${nodeId} 和 runId=${runId} 交给子代理执行。子代理完成后，主会话核对结论再运行 lm-spec node complete ${nodeId} --run-id ${runId}；宿主没有通知 API 时，子代理先运行 lm-spec node report ${nodeId} --run-id ${runId} --result-json <JSON>，主会话运行 lm-spec flow wait 后核对报告。`,
    }),
  });
}

/** Close a code-check run after the host confirms that its subagent session stopped. */
export async function commandNodeAbort(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'node abort');
  const nodeId = requirePosition(parsed, 0, 'node abort', '<code-check-node> --run-id <id> --reason <text> --session-stopped [--design <slug>]');
  const definition = context.flow.nodes.find(node => node.id === nodeId);
  if (!definition || definition.type !== 'code-check' || (definition.execution as Record<string, unknown> | undefined)?.mode !== 'subagent')
    throw new Error('节点 ' + nodeId + ' 不是 execution.mode=subagent 的 code-check 节点');
  const runId = flagValue(parsed.flags, 'run-id');
  const reason = flagValue(parsed.flags, 'reason');
  if (!runId) throw new Error('node abort 需要 --run-id <node start 返回的 ID>');
  if (!reason?.trim()) throw new Error('node abort 需要 --reason <中断原因>');
  if (!hasFlag(parsed.flags, 'session-stopped')) throw new Error('node abort 需要 --session-stopped，确认宿主子代理会话已经停止');
  const { relative } = await currentLedger(root, context);
  const updated = await runOperation(root, relative, { type: 'abortNode', nodeId, runId, reason, sessionStopped: true });
  const view = await deriveProjectFlowView(root, context, updated);
  output({
    message: '子代理检查节点已中止并设为 blocked：' + nodeId,
    nodeId,
    status: updated.nodes.find(node => node.id === nodeId)?.status,
    reason: reason.trim(),
    flowStatus: view.flowStatus,
    next: view.nextActions,
  });
}

/** Persist a code-check subagent result without applying its routing; the main agent reviews it. */
export async function commandNodeReport(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'node report');
  const nodeId = requirePosition(parsed, 0, 'node report', '<code-check-node> --result-json <JSON> [--design <slug>]');
  const definition = context.flow.nodes.find(node => node.id === nodeId);
  if (!definition || definition.type !== 'code-check') throw new Error(`节点 ${nodeId} 不是 code-check 节点`);
  const result = parseNodeResult(parsed, 'node report');
  const runId = flagValue(parsed.flags, 'run-id');
  if (!runId) throw new Error('node report 需要 --run-id <node start 返回的 ID>');
  const { relative, ledger } = await currentLedger(root, context);
  const updated = await runOperation(root, relative, { type: 'reportNode', nodeId, runId, result });
  const view = await deriveProjectFlowView(root, context, updated);
  output({ message: `子代理审查报告已写入账本，等待主会话核对：${nodeId}`, nodeId, status: updated.nodes.find(node => node.id === nodeId)?.status,
    report: updated.nodes.find(node => node.id === nodeId)?.report, flowStatus: view.flowStatus, next: view.nextActions });
}

/** Complete a non-task phase node after verifying any declared outputs and routing its result. */
export async function commandNodeComplete(root: string, parsed: ParsedArgs): Promise<void> {
  const context: DesignContext = await resolveDesign(root, parsed, 'node complete');
  const nodeId = requirePosition(parsed, 0, 'node complete', '<node> [--design <slug>]');
  const definition = context.flow.nodes.find((node) => node.id === nodeId);
  if (!definition) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  if (!['agent', 'code-check'].includes(definition.type))
    throw new Error(`节点 ${nodeId} 类型为 ${definition.type}，不能使用 node complete`);
  if (definition.taskExecution === true || (definition.taskSplit === true && definition.taskTarget === undefined))
    throw new Error(`节点 ${nodeId} 是编码 task 节点；完成状态由所属 task 的 review 推导`);
  const outputs = nodeOutputPaths(context, definition);

  const { ledger, relative } = await currentLedger(root, context);
  const nodeView = (await deriveProjectFlowView(root, context, ledger)).nodes.find((node) => node.id === nodeId);
  if (!['ready', 'running'].includes(nodeView?.status ?? 'pending'))
    throw new Error(`节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}，只有 ready 或 running 阶段可以 complete`);
  if (definition.type === 'code-check' && (definition.execution as Record<string, unknown> | undefined)?.mode === 'subagent' && nodeView?.status !== 'running')
    throw new Error('子代理 code-check 节点 ' + nodeId + ' 必须先运行 node start，再由主会话 complete');
  const result = parsed.flags['result-json'] === undefined
    ? ledger.nodes.find(node => node.id === nodeId)?.report?.result
    : parseNodeResult(parsed, 'node complete');
  const runId = flagValue(parsed.flags, 'run-id');
  if (nodeView?.status === 'running' && !runId) throw new Error('running code-check 节点 complete 需要 --run-id <node start 返回的 ID>');
  const updated = await runOperation(root, relative, {
    type: 'completeNode',
    nodeId,
    ...(runId ? { runId } : {}),
    outputs,
    result,
    submission: submission(context, ledger),
  });
  const view = await deriveProjectFlowView(root, context, updated);
  const status = updated.nodes.find((n) => n.id === nodeId)?.status;
  output({
    message: status === 'completed' ? '阶段节点已完成：' + nodeId : '已记录节点结论：' + nodeId,
    status,
    result,
    outputs,
    flowStatus: view.flowStatus,
    next: view.nextActions,
  });
}
