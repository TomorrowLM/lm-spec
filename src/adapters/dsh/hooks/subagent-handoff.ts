import type { SubagentHandoffRequest, SubagentHandoffResult } from '../../contract.ts';
import { renderAgentResourceContext } from '../../../prompts/agent-context.ts';
import { renderDshSubagentInstructions } from '../../../prompts/agent-handoff.ts';

/** Host-specific formatting for DSH's native subagent tool handoff. */
export function buildDshTaskSubagentHandoff(input: SubagentHandoffRequest): SubagentHandoffResult {
  const resourceContext = renderAgentResourceContext(input.resourceContext);
  const workLabel = input.nodeId ? '节点简报' : '任务简报';
  const sections = [input.prompt, `\n工作区：${input.workspaceRoot}`,
    ...(!input.nodeId ? [`${workLabel}：\n${input.brief}`] : []), ...(resourceContext ? [resourceContext] : [])];
  return {
    status: 'handoff', adapter: 'dsh', tool: 'lm_spec_start_subagent',
    arguments: { prompt: sections.join('\n'), label: input.label,
      ...(input.nodeId ? { nodeId: input.nodeId } : { taskId: input.taskId }), designId: input.designId, runId: input.runId },
    instructions: renderDshSubagentInstructions({ ...input, missingSkills: input.resourceContext.missingSkills }),
    metadata: {
      skills: input.resourceContext.skills.map(item => ({ name: item.name, path: item.path })),
      mcps: input.resourceContext.mcps.map(item => ({ server: item.server, tools: item.tools ?? [], required: item.required ?? false })),
    },
  };
}
