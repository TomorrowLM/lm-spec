import type { AgentResourceContext } from '../adapters/contract.js';

/** Build the shared resource context sent to a task Agent, independent of host transport. */
export function renderAgentResourceContext(context: AgentResourceContext): string {
  if (!context.resources.length && !context.skills.length && !context.mcps.length && !context.missingSkills.length) return '';
  const lines = [
    '# lm-spec Agent resources',
    '',
    `MCP mode: ${context.mcpMode}`,
    'Use declared resources only when they are available in the current Agent session.',
  ];
  for (const resource of context.resources) lines.push('', `## Attached resource`, `Read ${resource.path}`);
  for (const skill of context.skills) lines.push('', `## Skill: ${skill.name}`, `Read ${skill.path} and follow its instructions.`);
  if (context.mcps.length) {
    lines.push('', '## MCP tools');
    for (const mcp of context.mcps) {
      const tools = (mcp.tools ?? []).map(tool => context.mcpMode === 'gateway' ? `${mcp.server}__${tool}` : tool);
      lines.push(`- ${mcp.server}${tools.length ? `: ${tools.join(', ')}` : ' (declared by host)'}${mcp.required ? ' (required)' : ' (optional)'}`);
      if (mcp.instructions) lines.push(`  ${mcp.instructions}`);
    }
  }
  if (context.missingSkills.length) lines.push('', `Missing skills: ${context.missingSkills.join(', ')}`);
  lines.push('', 'If a required skill or MCP tool is unavailable, report blocked; do not claim it was used.');
  return lines.join('\n');
}

export function appendAgentResourceContext(prompt: string, context?: AgentResourceContext): string {
  if (!context) return prompt;
  const resources = renderAgentResourceContext(context);
  return resources ? `${prompt}\n\n${resources}` : prompt;
}

export function renderCopilotResourceReminder(): string {
  return 'Read the attached lm-spec skill and resource files before using them.';
}

export function renderRunIdReminder(prompt: string, runId: string): string {
  return `${prompt}\n\n本次 lm-spec 运行 ID：${runId}。提交任务结果时必须使用这个 --run-id，不能使用历史运行 ID。`;
}
