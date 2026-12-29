/** Prompt sent to the current Agent for an inline task or a started task session. */
function compactChatText(value: string | undefined): string | undefined {
  const compact = value?.replace(/\s+/g, ' ').trim();
  return compact || undefined;
}

export function buildTaskDispatchPrompt(input: {
  taskId: string;
  briefAbsolute: string;
  root: string;
  designId: string;
  runId?: string;
  checkpointPolling?: boolean;
  includeResources?: boolean;
  resources?: unknown;
  taskRequestPrompt?: string;
}): string {
  if (input.checkpointPolling) {
    return [
      `执行任务 ${input.taskId}。先读取当前工作区可用的 lm-spec SKILL.md 和任务简报 ${input.briefAbsolute}；按技能说明执行、处理返工检查点并回写结果。`,
      `工作区：${input.root}；需求：${input.designId}；本次运行：${input.runId ?? 'RUN_ID'}。`,
      compactChatText(input.taskRequestPrompt),
    ].filter(Boolean).join(' ');
  }
  const runFlag = input.runId ? ` --run-id ${input.runId}` : '';
  const checkpointNote = '若返回 pause_for_rework，保存进度并停止修改，等待主 Agent 交接。';
  const prompt = `请执行 lm-spec 任务 ${input.taskId}，完整简报见 ${input.briefAbsolute}。开始工作和每个重要阶段完成后，执行 lm-spec --cwd "${input.root}" task progress ${input.taskId} --design ${input.designId}${runFlag} --message "当前实际进展"。调用长时间工具前用同一命令增加 --tool "工具名称"，工具返回后再回报且不带 --tool；工具调用等待期间不因心跳间隔判未知。在开始修改前及每个安全检查点执行 lm-spec --cwd "${input.root}" task checkpoint ${input.taskId} --design ${input.designId} --run-id ${input.runId ?? 'RUN_ID'}；${checkpointNote}完成后必须执行 lm-spec --cwd "${input.root}" task submit ${input.taskId} --design ${input.designId}${runFlag} 回写结构化结论，不要只在对话里说明结果。`;
  return [prompt,
    ...(input.includeResources ? [`本次生效资源（按序执行）：${JSON.stringify(input.resources ?? [])}`] : []),
    ...(input.taskRequestPrompt ? [input.taskRequestPrompt] : []),
  ].join('\n');
}

/** Short prompt accompanying a host-native child-agent handoff. */
export function buildSubagentTaskHandoffPrompt(input: {
  taskId: string;
  root: string;
  designId: string;
  runId: string;
  taskRequestPrompt?: string;
  checkpointPolling?: boolean;
}): string {
  if (input.checkpointPolling) {
    return [
      `执行任务 ${input.taskId}。先读取当前工作区可用的 lm-spec SKILL.md 和任务简报，按技能说明执行任务、处理返工检查点并回写结果。`,
      `工作区：${input.root}；需求：${input.designId}；本次运行：${input.runId}。`,
      compactChatText(input.taskRequestPrompt),
    ].filter(Boolean).join(' ');
  }
  const checkpointNote = '返回 pause_for_rework 时保存进度并停止修改，等待主 Agent 交接。';
  const prompt = `请执行 lm-spec 任务 ${input.taskId}，按交接提供的任务简报执行并遵守其中的目标、范围、验收、资源和回写要求。开始修改前及每个安全检查点执行 lm-spec --cwd "${input.root}" task checkpoint ${input.taskId} --design ${input.designId} --run-id ${input.runId}；${checkpointNote}`;
  return input.taskRequestPrompt ? `${prompt}\n${input.taskRequestPrompt}` : prompt;
}

/** Prompt for a new host session after the previous task session was confirmed stopped. */
export function buildNewSessionReworkPrompt(input: {
  taskId: string;
  reworkId: string;
  runId: string;
  root: string;
  designId: string;
  taskFile: string;
  resultFile: string;
  checkpointPolling?: boolean;
}): string {
  if (input.checkpointPolling) {
    return `执行任务 ${input.taskId} 的返工 ${input.reworkId}。先读取当前工作区可用的 lm-spec SKILL.md 和完整任务文件 ${input.taskFile}，按最新返工记录处理，并核对已有工作、更新结果文件 ${input.resultFile}。工作区：${input.root}；需求：${input.designId}；本次运行：${input.runId}。按技能说明处理安全检查点，并用本次运行 ID 回写实际结果。`;
  }
  const submit = `lm-spec --cwd "${input.root}" task submit ${input.taskId} --design ${input.designId} --run-id ${input.runId}`;
  return `请执行 lm-spec 任务 ${input.taskId} 的返工 ${input.reworkId}，本次运行 ID 是 ${input.runId}。先读取完整任务文件 ${input.taskFile}，按其中最新返工记录修改；核对已有工作后更新结果文件 ${input.resultFile}。在开始修改前及每个安全检查点执行 lm-spec --cwd "${input.root}" task checkpoint ${input.taskId} --design ${input.designId} --run-id ${input.runId}；若检查点返回 pause_for_rework，保存进度并等待主会话交接。完成后执行 ${submit}，按实际结果填写 --status 与 --summary。`;
}

/** Prompt for continuing the verified original session with a rework update. */
export function buildResumeReworkPrompt(input: {
  taskId: string;
  reworkId: string;
  runId: string;
  root: string;
  designId: string;
  taskFile: string;
  resultFile: string;
}): string {
  const submit = `lm-spec --cwd "${input.root}" task submit ${input.taskId} --design ${input.designId} --run-id ${input.runId}`;
  return `请继续 lm-spec 任务 ${input.taskId}，本次运行 ID 是 ${input.runId}。请先重读原任务文件 ${input.taskFile} 中最新的返工记录 ${input.reworkId}；在原工作区 ${input.root} 修复并更新结果文件 ${input.resultFile}，完成后执行 ${submit}，提交时按实际结果填写 --status 与 --summary。`;
}

/** Ask a live DSH child to stop at its next safe point after a rework is recorded. */
export function buildReworkCheckpointPrompt(input: { taskId: string; designId: string; runId: string; reworkId: string; root: string }): string {
  return `主会话已登记返工 ${input.reworkId}。请不要开始新的修改；当前工具调用结束后，在工作区 ${input.root} 立即执行 lm-spec --cwd "${input.root}" task checkpoint ${input.taskId} --design ${input.designId} --run-id ${input.runId}。如果结果为 pause_for_rework，保存进度、停止旧 run 的修改并通知主会话到达检查点。`;
}
