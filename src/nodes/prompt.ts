import { activeNode } from './conditions.js';
import type { PlainObject } from '../project/config/index.js';
import type { Ledger } from '../storage/ledger/types.js';
import { evidencePath, nodeVariables, type DesignContext } from '../documents/design/context.js';
import { nodeOutputSpecs } from './outputs.js';
import { nodeInputContext } from './user-inputs.js';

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
  node = activeNode(node,ledger);
  const recorded = ledger.nodes.find(item=>item.id===node.id);
  const prereqs = (node.prerequisites ?? {}) as PlainObject;
  const selection = node.resourceSelection && typeof node.resourceSelection === 'object' && !Array.isArray(node.resourceSelection)
    ? node.resourceSelection as PlainObject : undefined;
  const selectionSkills = Array.isArray(selection?.skills) ? selection.skills as (string | PlainObject)[] : undefined;
  const selectionMcps = Array.isArray(selection?.mcp) ? selection.mcp as (string | PlainObject)[] : undefined;
  const selectionTools = Array.isArray(selection?.tools) ? selection.tools as string[] : undefined;
  const resourcesDisabled = selection?.mode === 'none';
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
  const legacySkills = Array.isArray(prereqs.skills) ? prereqs.skills : [];
  const legacyMcps = Array.isArray(prereqs.mcp) ? prereqs.mcp : [];
  const skills = resourcesDisabled ? [] : selectionSkills ? selectionSkills.map(item => typeof item === 'string' ? item : item.name).filter(Boolean) : legacySkills.map((item: any) => typeof item === 'string' ? item : item?.name).filter(Boolean);
  const rawMcps = resourcesDisabled ? [] : selectionMcps ?? legacyMcps;
  const mcpEntries = rawMcps.map((item: any) => typeof item === 'string'
    ? { server: item, required: false, tools: [], hostProvided: true }
    : { server: item.server, required: Boolean(item.required), tools: Array.isArray(item.tools) ? item.tools : [], hostProvided: false });
  const tools: string[] = resourcesDisabled ? [] : selectionTools ?? (Array.isArray(prereqs.tools) ? prereqs.tools.filter((item: unknown): item is string => typeof item === 'string' && Boolean(item)) : []);
  const resourceInstructions = Array.isArray(node.resourceInstructions) ? node.resourceInstructions : [];
  const resourceInstruction = (name: string): string | undefined => {
    const entry = resourceInstructions.find((item: PlainObject) => item?.resource === name && typeof item.instructions === 'string');
    if (entry) return entry.instructions;
    const skill = selectionSkills?.find(item => typeof item !== 'string' && item.name === name);
    const mcp = selectionMcps?.find(item => typeof item !== 'string' && item.server === name);
    return (skill && typeof skill !== 'string' ? skill.instructions : mcp && typeof mcp !== 'string' ? mcp.instructions : undefined) as string | undefined;
  };
  const legacyChoices = [
    ...skills.map((name: string) => ({ id: `skill:${name}`, kind: '技能', name, detail: resourceInstruction(name) })),
    ...mcpEntries.filter((item: any) => typeof item.server === 'string' && item.server).map((item: any) => ({
      id: `mcp:${item.server}`, kind: 'MCP', name: item.server,
      detail: [item.hostProvided ? '工具由宿主提供' : item.required ? '必需' : '可选', item.tools.length ? `工具：${item.tools.join('、')}` : '', resourceInstruction(item.server)].filter(Boolean).join('；'),
    })),
    ...tools.map(name => ({ id: `tool:${name}`, kind: '工具', name, detail: undefined })),
  ];
  const choiceById = new Map(legacyChoices.map(item => [item.id, item]));
  const resourceChoices = Array.isArray(selection?.order)
    ? (selection.order as string[]).map(id => choiceById.get(id)).filter(Boolean) as typeof legacyChoices
    : legacyChoices;
  const mcps = mcpEntries.map((item: any) => item.hostProvided
    ? `- ${item.server}（工具由宿主提供）`
    : `- ${item.server}${item.required ? '（必需）' : '（可选）'}${item.tools.length ? `；工具：${item.tools.join('、')}` : ''}`);
  const inputContext = nodeInputContext(ledger, node.id);
  const currentAnswers = (ledger.nodes.find(item => item.id === node.id)?.inputAnswers ?? {}) as Record<string, unknown>;
  const resourceInputDefinitions = selection ? (() => {
    const byRef = new Map<string, PlainObject>([
      ...(Array.isArray(selection.skills) ? selection.skills.map((item: any) => [
        `skill:${typeof item === 'string' ? item : item.name}`, typeof item === 'string' ? { name: item } : item,
      ] as const) : []),
      ...(Array.isArray(selection.mcp) ? selection.mcp.map((item: any) => [
        `mcp:${typeof item === 'string' ? item : item.server}`, typeof item === 'string' ? { server: item } : item,
      ] as const) : []),
    ]);
    const resourceOrder = Array.isArray(selection.order) ? selection.order as string[] : [...byRef.keys()];
    return resourceOrder.flatMap(ref => {
      const resource = byRef.get(ref);
      return (Array.isArray(resource?.inputs) ? resource.inputs as PlainObject[] : []).map(input => ({ ...input, whenResourceSelected: input.whenResourceSelected ?? ref }));
    });
  })() : [];
  const configuredInputs = Array.isArray(node.userInputs) ? node.userInputs as PlainObject[] : [
    ...(Array.isArray(selection?.inputs) ? selection.inputs as PlainObject[] : []),
    ...resourceInputDefinitions,
  ];
  const selectionMode = selection?.mode ?? (node.resourceSelection === true ? 'choose' : 'all');
  const hasResourceInput = selectionMode === 'choose' && resourceChoices.length > 0;
  const hasQuestionInput = hasResourceInput || configuredInputs.length > 0;
  const inputRequired = (item: PlainObject): boolean => {
    if (item.required === false) return false;
    if (typeof item.whenResourceSelected !== 'string') return true;
    if (selectionMode === 'none') return false;
    if (selectionMode === 'all') return true;
    const selected = currentAnswers.resources;
    return selected === undefined || (Array.isArray(selected) && (selected.includes('all') || selected.includes(item.whenResourceSelected)));
  };
  const missingQuestionInput = (hasResourceInput && currentAnswers.resources === undefined)
    || configuredInputs.some((item: PlainObject) => inputRequired(item) && currentAnswers[item.id] === undefined);
  const inputLines = hasQuestionInput ? [
    '',
    `## 用户输入${missingQuestionInput ? '（开始前必须完成）' : ''}`,
    ...(Object.keys(inputContext).length ? ['已收集的本节点及上游输入：', '```json', JSON.stringify(inputContext, null, 2), '```'] : []),
    ...(!missingQuestionInput && node.protocol===2 ? configuredInputs.filter((q:PlainObject)=>q.required===false && currentAnswers[q.id]===undefined)
      .map((q:PlainObject)=>'- '+q.id+'（'+q.label+'，可选）') : []),
    ...(missingQuestionInput ? [
      '先收集本节点尚缺的输入，再继续当前节点。资源按模板声明顺序执行；先确定资源选择，再按声明顺序询问适用的条件输入。宿主支持批量提问时也保持 inputs 配置顺序。优先使用当前会话实际提供的原生提问工具；不要根据 Agent 名称推测工具存在。没有可用工具，或工具不能准确表达字段类型/多选要求时，在聊天窗用普通文字提出同样的问题并等待用户回复。只使用当前会话实际提供的工具，不得声称已经弹框。用户回答前不要读取按选择才启用的技能、调用 MCP/工具或开始节点任务。',
      `收到当前问题的答案后，按下方 ID 整理成 JSON，并执行 node input 命令：lm-spec node input ${node.id} --design ${context.designId} --answers-json '<JSON>'。命令成功后重新读取节点状态及条件问题；不可猜答案或跳过必填项。`,
      ...(hasResourceInput && currentAnswers.resources === undefined ? [
        '资源选择字段名为 resources，值为以下 ID 的字符串数组；all 和 none 是独占值。',
        '只读取或调用用户所选资源；all 表示全部，none 表示不使用声明资源。',
        '- all：使用全部声明资源。',
        ...resourceChoices.map(item => `- ${item.id}：${item.kind} ${item.name}${item.detail ? `（${item.detail}）` : ''}`),
        '- none：不使用声明资源。',
      ] : []),
      ...configuredInputs.filter((q:PlainObject)=>currentAnswers[q.id] === undefined).flatMap((item: PlainObject) => [
        `- ${item.id}（${item.label}，${item.type}${item.required === false ? '，可选' : typeof item.whenResourceSelected === 'string' ? `，仅当选择 ${item.whenResourceSelected} 时必填` : '，必填'}）${item.help ? `：${item.help}` : ''}`,
        ...(Array.isArray(item.options) ? item.options.map((option: PlainObject) => `  - ${option.value}：${option.label}${option.description ? `（${option.description}）` : ''}`) : []),
        ...(typeof item.placeholder === 'string' ? [`  - 输入提示：${item.placeholder}`] : []),
      ]),
    ] : ['必填输入已保存；按已确认值继续当前节点，不要重复询问。']),
  ] : [];
  const selectionOrder = Array.isArray(selection?.order) ? (selection.order as string[]).map((id, index) => `- ${index + 1}. ${id}`) : [];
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
    ...(recorded?.retryReason ? ['本次补充或返工要求：'+recorded.retryReason] : []),
    ...(node.missingResources?.length ? ['必要资源缺失，请调整选择或补齐：'+node.missingResources.map((i:PlainObject)=>i.name).join('、')] : []),
    ...((node.dependsOn ?? []).flatMap((id:string)=>{
      const result = ledger.nodes.find(item=>item.id===id)?.result;
      return result ? [id+' 结论：'+JSON.stringify(result)] : [];
    })),
    resolvedText(context, node, node.instructions),
    ...(typeof node.prompt === 'string' ? ['', '## 确认问题', resolvedText(context, node, node.prompt)] : []),
    '',
    '## 上游输入（开始前读取）',
    ...(inputs.length ? inputs.map(input => `- ${input.nodeId} (${input.artifact})${input.detail ? `：${input.detail}` : input.paths.length ? `：${input.paths.join('、')}` : '：未声明文件产出'}`) : ['- 无声明的文件输入']),
    ...((Array.isArray(node.sources) && node.sources.length) || (Array.isArray(node.source) && node.source.length)
      ? ['', '## 来源要求', '```json', JSON.stringify(resolveStructured(context, node, node.sources ?? node.source), null, 2), '```']
      : []),
    ...(Array.isArray(node.commands) && node.commands.length ? ['', '## 必须执行的命令', ...node.commands.map((command: string) => `- ${command}`)] : []),
    ...(selectionOrder.length ? ['', node.protocol === 2 ? '## 资源执行顺序' : '## resourceSelection 的执行顺序', ...selectionOrder] : []),
    '',
    ...inputLines,
    ...(missingQuestionInput ? [] : [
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
