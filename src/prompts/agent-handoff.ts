import type { SubagentHandoffContext } from '../adapters/contract.js';

export function renderDshSubagentInstructions(input: Pick<SubagentHandoffContext, 'workspaceRoot' | 'taskId' | 'nodeId' | 'designId' | 'runId'> & { missingSkills?: string[] }): string {
  const cli = `lm-spec --cwd "${input.workspaceRoot}"`;
  if (input.nodeId) return [
    '在当前 DSH 主会话调用原生 subagent 工具，并将 arguments 原样传入；子代理完成后由 DSH 通知回发起会话。',
    `收到子代理完成通知后，主会话检查审查结论，再运行 ${cli} node complete ${input.nodeId} --design ${input.designId} --run-id ${input.runId}；不要让子代理替主会话完成节点或触发 routing。`,
    '子代理只审查，不修改代码；按节点简报返回问题、证据、结论和受影响 task。',
    ...(input.missingSkills?.length ? [`子代理工作区缺少技能：${input.missingSkills.join('、')}；不能声称已读取，无法补齐时明确说明。`] : []),
  ].join('\n');
  const progress = (status: 'running' | 'completed', message: string) =>
    `${cli} task progress ${input.taskId} --design ${input.designId} --run-id ${input.runId} --source host --session-id <full child name> --host-status ${status} --message "${message}"`;
  return [
    '在当前 DSH 主会话调用原生 subagent 工具，并将 arguments 原样传入；不要调用 lm-spec 插件提供的私有启动工具。',
    `工具返回 started subagent <name> 后，使用实际返回的完整 name 记录运行身份：${progress('running', 'DSH 子代理已启动')}。`,
    'DSH 会在子代理完成时通知当前主会话；收到通知后检查任务账本和结果文件，不要仅凭通知判定成功。',
    '用户返工请求应用后，按 CLI 输出调用 DSH 原生 send_message 通知该子代理到达 task checkpoint；返工启动后再用同一工具交付新 runId。',
    '子代理必须按任务简报执行并调用 task submit；宿主状态不能代替 submit 或主 Agent review。失败或受阻时按实际结论提交 blocked；unknown 时核实，不自动重派。',
    ...(input.missingSkills?.length ? [`子代理工作区缺少技能：${input.missingSkills.join('、')}；不能声称已读取，无法补齐时按 blocked 回报。`] : []),
  ].join('\n');
}

export function renderCodexSubagentInstructions(input: Pick<SubagentHandoffContext, 'workspaceRoot' | 'taskId' | 'nodeId' | 'designId' | 'runId'> & { missingSkills?: string[] }): string {
  if (input.nodeId) return [
    '在当前 Codex 主会话使用宿主提供的原生子代理委派能力执行只读代码审查；将 arguments.prompt、workspaceRoot 和 files 原样交给子代理。',
    `子代理完成后把审查结论返回主会话；主会话核对后运行 lm-spec --cwd "${input.workspaceRoot}" node complete ${input.nodeId} --design ${input.designId} --run-id ${input.runId}。`,
    '不要启动 codex exec 嵌套会话，不要让子代理替主会话完成节点或触发 routing。',
    ...(input.missingSkills?.length ? [`子代理工作区缺少技能：${input.missingSkills.join('、')}；不得声称已读取，无法补齐时说明。`] : []),
  ].join('\n');
  return [
    '在当前 Codex 主会话使用宿主提供的原生子代理委派能力启动此任务，并将 arguments.prompt、workspaceRoot 和 files 原样交给子代理；不要启动 codex exec 嵌套会话。',
    `子代理启动后，使用 lm-spec --cwd "${input.workspaceRoot}" task progress ${input.taskId} --design ${input.designId} --run-id ${input.runId} --source host --session-id <子代理会话 ID> --host-status running --message "Codex 子代理已启动" 记录实际会话。`,
    '子代理必须按简报报告进度并调用 task submit；宿主会话状态不能代替 submit 或主 Agent review。无法启动或能力缺失时，按 blocked 回报，不要把任务留在 running。',
    ...(input.missingSkills?.length ? [`子代理工作区未找到技能：${input.missingSkills.join('、')}；不得声称已读取，必要时按 blocked 回报。`] : []),
  ].join('\n');
}
