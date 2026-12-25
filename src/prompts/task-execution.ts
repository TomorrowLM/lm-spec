/** Prompt sent to the current Agent for an inline task or a started task session. */
export function buildTaskDispatchPrompt(input: {
  taskId: string;
  briefAbsolute: string;
  root: string;
  designId: string;
  runId?: string;
  includeResources?: boolean;
  resources?: unknown;
  taskRequestPrompt?: string;
}): string {
  const runFlag = input.runId ? ` --run-id ${input.runId}` : '';
  const prompt = `请执行 lm-spec 任务 ${input.taskId}，完整简报见 ${input.briefAbsolute}。开始工作和每个重要阶段完成后，执行 lm-spec --cwd "${input.root}" task progress ${input.taskId} --design ${input.designId}${runFlag} --message "当前实际进展"。调用长时间工具前用同一命令增加 --tool "工具名称"，工具返回后再回报且不带 --tool；工具调用等待期间不因心跳间隔判未知。在开始修改前及每个安全检查点执行 lm-spec --cwd "${input.root}" task checkpoint ${input.taskId} --design ${input.designId} --run-id ${input.runId ?? 'RUN_ID'}；返回 pause_for_rework 时保存进度并停止修改，等待主 Agent 交接。完成后必须执行 lm-spec --cwd "${input.root}" task submit ${input.taskId} --design ${input.designId}${runFlag} 回写结构化结论，不要只在对话里说明结果。`;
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
}): string {
  const prompt = `请执行 lm-spec 任务 ${input.taskId}，按交接提供的任务简报执行并遵守其中的目标、范围、验收、资源和回写要求。开始修改前及每个安全检查点执行 lm-spec --cwd "${input.root}" task checkpoint ${input.taskId} --design ${input.designId} --run-id ${input.runId}；返回 pause_for_rework 时保存进度并停止修改，等待主 Agent 交接。`;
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
}): string {
  const submit = `lm-spec --cwd "${input.root}" task submit ${input.taskId} --design ${input.designId} --run-id ${input.runId}`;
  return `请执行 lm-spec 任务 ${input.taskId} 的返工 ${input.reworkId}，本次运行 ID 是 ${input.runId}。先读取完整任务文件 ${input.taskFile}，按其中最新返工记录修改；核对已有工作后更新结果文件 ${input.resultFile}。在开始修改前及每个安全检查点执行 lm-spec --cwd "${input.root}" task checkpoint ${input.taskId} --design ${input.designId} --run-id ${input.runId}；返回 pause_for_rework 时保存并停止。完成后执行 ${submit}，按实际结果填写 --status 与 --summary。`;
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
