import type { PlainObject } from '../project/config/index.js';
import type { Ledger } from '../storage/ledger/types.js';
import { evidencePath, nodeVariables, type DesignContext } from '../documents/design/context.js';
import { nodeOutputSpecs } from './outputs.js';

function resolvedText(context: DesignContext, node: PlainObject, value: unknown): string {
  const source = typeof value === 'string' ? value.trim() : '';
  if (!source) return '（节点未声明 instructions）';
  const variables = nodeVariables(context, { nodeId: node.id, nodeEvidence: evidencePath(context, node.id) });
  return source.replace(/\{([a-zA-Z_][\w]*(?:\.[a-zA-Z_][\w-]*)*)\}/g, (match, name: string) => {
    if (typeof variables[name] === 'string') return variables[name];
    if (!name.includes('.')) return match;
    let cursor: any = context.config;
    for (const key of name.split('.')) {
      if (!cursor || typeof cursor !== 'object' || !(key in cursor)) return match;
      cursor = cursor[key];
    }
    return typeof cursor === 'string' || typeof cursor === 'number' ? String(cursor) : match;
  });
}

function resolveStructured(context: DesignContext, node: PlainObject, value: unknown): unknown {
  if (typeof value === 'string') return resolvedText(context, node, value);
  if (Array.isArray(value)) return value.map(item => resolveStructured(context, node, item));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, resolveStructured(context, node, item)]));
  return value;
}

function inputArtifacts(context: DesignContext, ledger: Ledger, node: PlainObject): { nodeId: string; artifact: string; paths: string[]; detail?: string }[] {
  const specs = Array.isArray(node.inputs) ? node.inputs : [];
  const inputs: { nodeId: string; artifact: string; paths: string[]; detail?: string }[] = [];
  for (const input of specs) {
    const source = context.flow.nodes.find(item => item.id === input.node);
    if (!source) continue;
    const record = ledger.nodes.find(item => item.id === source.id);
    if (input.artifact === 'conversation') {
      inputs.push({ nodeId: source.id, artifact: 'conversation', paths: [], detail: '参照当前聊天窗中该节点已展示的输入卡和可见输出；此类结论不存入文件' });
      continue;
    }
    if (input.artifact === 'decision') {
      inputs.push({ nodeId: source.id, artifact: 'decision', paths: [], detail: record?.decisionNote ? `确认记录：${record.decisionNote}` : `确认状态：${record?.status ?? '未知'}` });
      continue;
    }
    let paths: string[];
    if (input.artifact === 'results') {
      paths = ledger.tasks.filter(task => task.nodeId === source.id).map(task => task.resultFile);
    } else {
      const recorded = record?.appliedTargets?.length ? record.appliedTargets : record?.completedOutputs ?? [];
      paths = recorded.length ? [...recorded] : nodeOutputSpecs(context, source).map(spec => spec.file);
    }
    inputs.push({ nodeId: source.id, artifact: input.artifact ?? 'outputs', paths: [...new Set(paths)] });
  }
  return inputs;
}

/** Assemble the node-specific prompt card for display and reuse by the executing agent. */
export function buildNodePrompt(context: DesignContext, ledger: Ledger, node: PlainObject): string {
  const prereqs = node.prerequisites ?? {};
  const inputs = inputArtifacts(context, ledger, node);
  const tasks = ledger.tasks.filter(task => task.nodeId === node.id);
  const taskIdToken = '__LM_SPEC_TASK_ID_PATTERN__';
  // taskExecution 节点的输出模板通常包含 taskId；节点输入卡没有单个任务上下文，
  // 因此直接列出账本中每个任务的结果文件；taskSplit 节点则保留通用 taskId 路径模式。
  const outputSpecs: { file: string; template?: string }[] = node.taskExecution === true
    ? tasks.map(task => ({ file: task.resultFile }))
    : nodeOutputSpecs(context, node, node.taskSplit === true ? { taskId: taskIdToken } : {});
  const outputs = outputSpecs.map(item => ({
    ...item,
    file: item.file.replaceAll(taskIdToken, '{taskId}'),
  }));
  const skills = (prereqs.skills ?? []).map((item: any) => typeof item === 'string' ? item : item?.name).filter(Boolean);
  const mcpEntries = (prereqs.mcp ?? []).map((item: any) => typeof item === 'string'
    ? { server: item, required: false, tools: [], hostProvided: true }
    : { server: item.server, required: Boolean(item.required), tools: Array.isArray(item.tools) ? item.tools : [], hostProvided: false });
  const tools: string[] = Array.isArray(prereqs.tools) ? prereqs.tools.filter((item: unknown): item is string => typeof item === 'string' && Boolean(item)) : [];
  const resourceInstructions = Array.isArray(node.resourceInstructions) ? node.resourceInstructions : [];
  const resourceInstruction = (name: string): string | undefined => {
    const entry = resourceInstructions.find((item: PlainObject) => item?.resource === name && typeof item.instructions === 'string');
    return entry?.instructions;
  };
  const resourceChoices = [
    ...skills.map((name: string) => ({ kind: '技能', name, detail: resourceInstruction(name) })),
    ...mcpEntries.filter((item: any) => typeof item.server === 'string' && item.server).map((item: any) => ({
      kind: 'MCP', name: item.server,
      detail: [item.hostProvided ? '工具由宿主提供' : item.required ? '必需' : '可选', item.tools.length ? `工具：${item.tools.join('、')}` : '', resourceInstruction(item.server)].filter(Boolean).join('；'),
    })),
    ...tools.map(name => ({ kind: '工具', name, detail: undefined })),
  ];
  const mcps = mcpEntries.map((item: any) => item.hostProvided
    ? `- ${item.server}（工具由宿主提供）`
    : `- ${item.server}${item.required ? '（必需）' : '（可选）'}${item.tools.length ? `；工具：${item.tools.join('、')}` : ''}`);
  const selectionLines = node.resourceSelection === true && resourceChoices.length ? [
    '',
    '## 资源选择（先等用户选择）',
    '请将下列选项展示在聊天窗，等待用户选择后再开始节点工作。“全部”和“都不选”是独占选项；具体资源可以多选。用户选“全部”时使用全部资源；选具体项时只读取或调用选中的资源；选“都不选”时不使用下列资源。选择不明确时先追问。用户回复前，不得读取技能文件、调用 MCP/工具或开始节点任务。',
    '- [ ] 全部：使用下面列出的所有技能、MCP 和工具。',
    ...resourceChoices.map(item => `- [ ] ${item.kind}：${item.name}${item.detail ? `（${item.detail}）` : ''}`),
    '- [ ] 都不选：本阶段不读取或调用上述资源。',
  ] : [];
  const execution = (node.execution ?? {}) as PlainObject;
  const group = typeof execution.group === 'string' ? execution.group : undefined;
  const peers = group
    ? context.flow.nodes.filter(item => (item.execution as PlainObject | undefined)?.group === group && item.id !== node.id).map(item => `${item.name ?? item.id} (${item.id})`)
    : [];
  const lines = [
    `# 节点执行输入：${node.name ?? node.id} (${node.id})`,
    '',
    `- 需求：${ledger.title ?? context.designId} (${context.designId})`,
    `- 流程：${context.flowName}`,
    `- 节点类型：${node.type}`,
    ...(execution.mode ? [`- 执行方式：${execution.mode === 'subagent' ? '子代理' : '内联'}`] : []),
    ...(execution.parallel === true && group ? [`- 并行组：${group}${peers.length ? `；同时执行：${peers.join('、')}` : ''}`] : []),
    '',
    '## 节点指令',
    resolvedText(context, node, node.instructions),
    ...(typeof node.prompt === 'string' ? ['', '## 确认问题', resolvedText(context, node, node.prompt)] : []),
    '',
    '## 上游输入（开始前读取）',
    ...(inputs.length ? inputs.map(input => `- ${input.nodeId} (${input.artifact})${input.detail ? `：${input.detail}` : input.paths.length ? `：${input.paths.join('、')}` : '：未声明文件产出'}`) : ['- 无声明的文件输入']),
    ...((Array.isArray(node.sources) && node.sources.length) || (Array.isArray(node.source) && node.source.length)
      ? ['', '## 来源要求', '```json', JSON.stringify(resolveStructured(context, node, node.sources ?? node.source), null, 2), '```']
      : []),
    ...(Array.isArray(node.commands) && node.commands.length ? ['', '## 必须执行的命令', ...node.commands.map((command: string) => `- ${command}`)] : []),
    '',
    ...(selectionLines.length ? selectionLines : [
      '',
      '## 可用资源',
      `- 技能：${skills.length ? skills.join('、') : '无声明'}`,
      ...(mcps.length ? mcps : ['- MCP：无声明']),
      ...(tools.length ? [`- 工具：${tools.join('、')}`] : []),
      ...resourceInstructions.map((item: PlainObject) => `- ${item.resource}：${item.instructions}`),
    ]),
    '',
    '## 预期产出',
    ...(outputs.length ? outputs.map(item => `- ${item.file}${item.template ? `（模板：${item.template}）` : ''}`) : ['- 无文件产出']),
    ...(tasks.length ? ['', '## 归属任务', ...tasks.map(task => `- ${task.id}（${task.status}）：${task.title}；任务说明 ${task.task ?? '见账本'}；结果 ${task.resultFile}`)] : []),
    '',
    '本输入卡只包含该节点的有效流程指令与声明资源，不包含宿主隐藏的系统提示或 MCP 工具内部定义。请按节点指令执行；缺少资料或能力时明确报告，不得猜测。',
  ];
  return lines.join('\n');
}
