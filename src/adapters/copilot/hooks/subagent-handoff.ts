import type { SubagentHandoffRequest, SubagentHandoffResult } from '../../contract.ts';
import { renderAgentResourceContext } from '../../../prompts/agent-context.ts';

/** Build a VS Code Agent Host session-creation call for the current Copilot parent session. */
export function buildCopilotSubagentHandoff(input: SubagentHandoffRequest): SubagentHandoffResult {
  const resources = renderAgentResourceContext(input.resourceContext);
  const cli = `lm-spec --cwd "${input.workspaceRoot}"`;
  const checkpoint = input.taskId
    ? `返工检查点：开始执行、关键阶段结束和提交前运行 ${cli} task checkpoint ${input.taskId} --design ${input.designId} --run-id ${input.runId}；如果返回 pause_for_rework，立即停止当前实现并报告主会话。`
    : undefined;
  const prompt = [input.prompt, `工作区：${input.workspaceRoot}`,
    ...(!input.nodeId ? [`任务简报：\n${input.brief}`] : []), checkpoint, ...(resources ? [resources] : [])].filter(Boolean).join('\n\n');
  const instructions = input.nodeId
    ? [
      '请在当前 VS Code Agent Host 会话调用 create_session，并将 arguments 原样传入；relationship=currentSession 会关联当前主会话。',
      `工具返回 session URI 后，主会话保存该 URI，并在子代理完成后核对审查结论，再运行 ${cli} node complete ${input.nodeId} --design ${input.designId} --run-id ${input.runId}。`,
      '子代理只审查，不修改代码；不要让子代理替主会话完成节点或触发 routing。',
    ].join('\n')
    : [
      '请在当前 VS Code Agent Host 会话调用 create_session，并将 arguments 原样传入；relationship=currentSession 会关联当前主会话。',
      `工具返回 session URI 后，立即运行 ${cli} task progress ${input.taskId} --design ${input.designId} --run-id ${input.runId} --source host --session-id <session URI> --host-status running --message "Copilot 子代理已启动"，记录真实会话。`,
      '收到子代理完成消息后核对账本和结果文件；宿主状态不能代替 task submit 或主 Agent review。',
      '用户返工请求应用后，按 CLI 输出调用 send_message，先用 delivery=steer 要求子代理到安全检查点暂停；暂停确认后再用 delivery=queue 发送新的 runId 和返工要求。',
    ].join('\n');
  return {
    status: 'handoff', adapter: 'copilot', tool: 'create_session',
    arguments: { relationship: 'currentSession', title: input.label, prompt },
    instructions,
    metadata: {
      skills: input.resourceContext.skills.map(item => ({ name: item.name, path: item.path })),
      mcps: input.resourceContext.mcps.map(item => ({ server: item.server, tools: item.tools ?? [], required: item.required ?? false })),
    },
  };
}
