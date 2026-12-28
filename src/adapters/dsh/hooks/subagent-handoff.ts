import type { SubagentHandoffRequest, SubagentHandoffResult } from '../../contract.ts';
import { renderAgentResourceContext } from '../../../prompts/agent-context.ts';
import { renderDshSubagentInstructions } from '../../../prompts/agent-handoff.ts';

/** Host-specific formatting for DSH's native subagent tool handoff. */
export function buildDshTaskSubagentHandoff(input: SubagentHandoffRequest): SubagentHandoffResult {
  const resourceContext = renderAgentResourceContext(input.resourceContext);
  const workLabel = input.nodeId ? '节点简报' : '任务简报';
  const sections = [input.prompt, `\n工作区：${input.workspaceRoot}`, `主会话运行 ID：${input.runId}`,
    ...(!input.nodeId ? [`${workLabel}：\n${input.brief}`] : []), ...(resourceContext ? [resourceContext] : [])];
  const target = input.taskId ?? input.nodeId!;
  const suffix = input.runId.replace(/[^a-zA-Z0-9]/g, '').slice(-10).toLowerCase() || 'run';
  const name = `lm-spec-${target.replace(/[^a-zA-Z0-9_-]/g, '-').toLowerCase()}-${suffix}`.slice(0, 64);
  return {
    status: 'handoff', adapter: 'dsh', tool: 'subagent',
    arguments: { name, description: input.label, cwd: input.workspaceRoot, prompt: sections.join('\n') },
    instructions: renderDshSubagentInstructions({ ...input, missingSkills: input.resourceContext.missingSkills }),
    metadata: {
      skills: input.resourceContext.skills.map(item => ({ name: item.name, path: item.path })),
      mcps: input.resourceContext.mcps.map(item => ({ server: item.server, tools: item.tools ?? [], required: item.required ?? false })),
    },
  };
}
