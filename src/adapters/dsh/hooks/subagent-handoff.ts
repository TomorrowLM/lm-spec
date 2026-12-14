import type { SubagentHandoffRequest, SubagentHandoffResult } from '../../contract.ts';

/** Host-specific formatting for DSH's native subagent tool handoff. */
export function buildDshTaskSubagentHandoff(input: SubagentHandoffRequest): SubagentHandoffResult {
  const cli = `lm-spec --cwd "${input.workspaceRoot}"`;
  const progress = (status: 'running' | 'completed' | 'failed' | 'unknown', message: string) =>
    `${cli} task progress ${input.taskId} --design ${input.designId} --run-id ${input.runId} --source host --session-id <childId> --host-status ${status} --message "${message}"`;
  const sections = [input.prompt, `\n工作区：${input.workspaceRoot}`, `任务简报：\n${input.brief}`];
  for (const resource of input.resourceContext.resources) if (resource.content !== undefined) sections.push(`\n附加资料 ${resource.path}：\n${resource.content}`);
  for (const skill of input.resourceContext.skills) if (skill.content !== undefined) sections.push(`\n技能 ${skill.name}（${skill.path}）完整指令：\n${skill.content}`);
  if (input.resourceContext.mcps.length) {
    sections.push(`\n节点声明的 MCP 工具（${input.resourceContext.mcpMode} 模式）：`);
    for (const mcp of input.resourceContext.mcps) {
      const toolNames = (mcp.tools ?? []).map(tool => input.resourceContext.mcpMode === 'gateway' ? `${mcp.server}__${tool}` : tool);
      sections.push(`- ${mcp.server}${toolNames.length ? `：${toolNames.join('、')}` : ''}${mcp.required ? '（必需）' : ''}${mcp.instructions ? `\n  使用说明：${mcp.instructions}` : ''}`);
    }
    sections.push('请通过当前 Agent 宿主实际提供的同名 MCP 服务调用；如果当前会话没有这些工具，按受阻结论提交，不要假装调用成功。');
  }
  const missing = input.resourceContext.missingSkills.length ? `缺失技能：${input.resourceContext.missingSkills.join('、')}。无法补齐时按 blocked 回报。` : '';
  return {
    status: 'handoff', adapter: 'dsh', tool: 'lm_spec_start_subagent',
    arguments: { prompt: sections.join('\n'), label: input.label, taskId: input.taskId, designId: input.designId, runId: input.runId },
    instructions: [
      '在当前 DSH 主会话调用 lm_spec_start_subagent，并将 arguments 原样传入；该子代理可用工具由当前 DSH 宿主提供。',
      `启动后记录：${progress('running', 'DSH 子代理已启动')}。`,
      '收到完成通知后查询子代理状态，并持续把 running、completed、failed 或 unknown 同步到账本。',
      `状态同步示例：${progress('completed', 'DSH 子代理已完成')}。`,
      `子代理必须按任务简报执行并调用 task submit；宿主状态不能代替 submit 或主 Agent review。失败或受阻时按实际结论提交 blocked；unknown 时核实，不自动重派。`,
      missing,
    ].filter(Boolean).join('\n'),
    metadata: {
      skills: input.resourceContext.skills.map(item => ({ name: item.name, path: item.path })),
      mcps: input.resourceContext.mcps.map(item => ({ server: item.server, tools: item.tools ?? [], required: item.required ?? false })),
    },
  };
}
