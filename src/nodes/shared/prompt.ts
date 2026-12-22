import { activeNode } from './conditions.js';
import type { PlainObject } from '../../project/config/index.js';
import type { Ledger } from '../../storage/ledger/types.js';
import { evidencePath, nodeVariables, type DesignContext } from '../../documents/design/context.js';
import { nodeOutputSpecs } from './outputs.js';
import { nodeInputContext } from './inputs.js';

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
  const selection = node.resourceSelection && typeof node.resourceSelection === 'object' && !Array.isArray(node.resourceSelection)
    ? node.resourceSelection as PlainObject : undefined;
  const selectionSkills = Array.isArray(selection?.skills) ? selection.skills as (string | PlainObject)[] : undefined;
  const selectionMcps = Array.isArray(selection?.mcp) ? selection.mcp as (string | PlainObject)[] : undefined;
  const selectionTools = Array.isArray(selection?.tools) ? selection.tools as string[] : undefined;
  const resourcesDisabled = selection?.mode === 'none';
  const inputs = inputArtifacts(context, ledger, node);
  const dependencies = new Set<string>(Array.isArray(node.dependsOn) ? node.dependsOn : []);
  const references = new Set<string>(Array.isArray(node.references) ? node.references : []);
  const dependencyInputs = inputs.filter(input => dependencies.has(input.nodeId));
  const referenceInputs = inputs.filter(input => references.has(input.nodeId));
  const otherInputs = inputs.filter(input => !dependencies.has(input.nodeId) && !references.has(input.nodeId));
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
  const skills = resourcesDisabled ? [] : (selectionSkills ?? []).map(item => typeof item === 'string' ? item : item.name).filter(Boolean);
  const rawMcps = resourcesDisabled ? [] : selectionMcps ?? [];
  const mcpEntries = rawMcps.map((item: any) => typeof item === 'string'
    ? { server: item, required: false, tools: [], hostProvided: true }
    : { server: item.server, required: Boolean(item.required), tools: Array.isArray(item.tools) ? item.tools : [], hostProvided: false });
  const tools: string[] = resourcesDisabled ? [] : selectionTools ?? [];
  const resourceInstructions = Array.isArray(node.resourceInstructions) ? node.resourceInstructions : [];
  const resourceInstruction = (name: string): string | undefined => {
    const entry = resourceInstructions.find((item: PlainObject) => item?.resource === name && typeof item.instructions === 'string');
    if (entry) return entry.instructions;
    const skill = selectionSkills?.find(item => typeof item !== 'string' && item.name === name);
    const mcp = selectionMcps?.find(item => typeof item !== 'string' && item.server === name);
    return (skill && typeof skill !== 'string' ? skill.instructions : mcp && typeof mcp !== 'string' ? mcp.instructions : undefined) as string | undefined;
  };
  const declaredChoices = [
    ...skills.map((name: string) => ({ id: `skill:${name}`, kind: '技能', name, detail: resourceInstruction(name) })),
    ...mcpEntries.filter((item: any) => typeof item.server === 'string' && item.server).map((item: any) => ({
      id: `mcp:${item.server}`, kind: 'MCP', name: item.server,
      detail: [item.hostProvided ? '工具由宿主提供' : item.required ? '必需' : '可选', item.tools.length ? `工具：${item.tools.join('、')}` : '', resourceInstruction(item.server)].filter(Boolean).join('；'),
    })),
    ...tools.map(name => ({ id: `tool:${name}`, kind: '工具', name, detail: undefined })),
  ];
  const choiceById = new Map(declaredChoices.map(item => [item.id, item]));
  const resourceChoices = Array.isArray(selection?.order)
    ? (selection.order as string[]).map(id => choiceById.get(id)).filter(Boolean) as typeof declaredChoices
    : declaredChoices;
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
  const selectionMode = selection?.mode ?? 'all';
  const hasResourceInput = selectionMode === 'choose' && resourceChoices.length > 0;
  const hasQuestionInput = hasResourceInput || configuredInputs.length > 0;
  const inputActive = (item: PlainObject): boolean => {
    if (typeof item.whenResourceSelected !== 'string') return true;
    if (selectionMode === 'none') return false;
    if (selectionMode === 'all') return true;
    const selected = currentAnswers.resources;
    return Array.isArray(selected) && (selected.includes('all') || selected.includes(item.whenResourceSelected));
  };
  const activeUnansweredInputs = configuredInputs.filter((item: PlainObject) => inputActive(item) && currentAnswers[item.id] === undefined);
  const missingQuestionInput = (hasResourceInput && currentAnswers.resources === undefined)
    || activeUnansweredInputs.some((item: PlainObject) => item.required !== false);
  const needsInteraction = (hasResourceInput && currentAnswers.resources === undefined) || activeUnansweredInputs.length > 0;
  const inputLines = hasQuestionInput ? [
    '',
    `## 用户输入${needsInteraction ? (missingQuestionInput ? '（开始前需要收集）' : '（可选补充）') : ''}`,
    ...(Object.keys(inputContext).length ? ['已收集的本节点及上游输入：', '```json', JSON.stringify(inputContext, null, 2), '```'] : []),
    ...(needsInteraction ? [
      '先收集本节点尚缺的输入，再继续当前节点。资源按模板声明顺序执行；先确定资源选择，再展示由该选择启用的条件问题。对当前已激活且彼此独立的问题，尽量一次向用户展示并收集，保持 inputs 配置顺序。优先使用当前会话实际提供的原生提问工具；不要根据 Agent 名称推测工具存在。没有可用工具，或工具不能准确表达字段类型/多选要求时，在聊天窗一次提出同一轮问题并等待用户回复。只使用当前会话实际提供的工具，不得声称已经弹框。用户回答前不要读取按选择才启用的技能、调用 MCP/工具或开始节点任务。',
      `收到当前轮次的答案后，按下方 ID 整理成 JSON，并用一次 node input 命令提交：lm-spec node input ${node.id} --design ${context.designId} --answers-json '<JSON>'。命令成功后重新读取节点状态及新激活的条件问题；不可猜答案或跳过必填项。`,
      ...(hasResourceInput && currentAnswers.resources === undefined ? [
        '资源选择字段名为 resources，值为以下 ID 的字符串数组；all 和 none 是独占值。',
        '只读取或调用用户所选资源；all 表示全部，none 表示不使用声明资源。',
        '- all：使用全部声明资源。',
        ...resourceChoices.map(item => `- ${item.id}：${item.kind} ${item.name}${item.detail ? `（${item.detail}）` : ''}`),
        '- none：不使用声明资源。',
      ] : []),
      ...activeUnansweredInputs.flatMap((item: PlainObject) => [
        `- ${item.id}（${item.label}，${item.type}${item.required === false ? '，可选' : typeof item.whenResourceSelected === 'string' ? `，仅当选择 ${item.whenResourceSelected} 时必填` : '，必填'}）${item.help ? `：${item.help}` : ''}`,
        ...(Array.isArray(item.options) ? item.options.map((option: PlainObject) => `  - ${option.value}：${option.label}${option.description ? `（${option.description}）` : ''}`) : []),
        ...(typeof item.placeholder === 'string' ? [`  - 输入提示：${item.placeholder}`] : []),
      ]),
    ] : ['本轮输入已保存；按已确认值继续当前节点，不要重复询问。']),
  ] : [];
  const execution = (node.execution ?? {}) as PlainObject;
  const group = typeof execution.group === 'string' ? execution.group : undefined;
  const peers = group
    ? context.flow.nodes.filter(item => (item.execution as PlainObject | undefined)?.group === group && item.id !== node.id).map(item => `${item.name ?? item.id} (${item.id})`)
    : [];
  const instructionLines = [
    ...(recorded?.retryReason ? ['本次补充或返工要求：' + recorded.retryReason] : []),
    ...((node.lifecycle as PlainObject | undefined)?.completion?.mode === 'user-explicit'
      ? ['本节点采用 user-explicit 完成方式：用户回答问题后继续留在当前节点，不得据此自行进入下一节点；只有用户明确要求完成当前节点或进入下一步后，才整理产物并运行 node complete。']
      : []),
    ...((node.lifecycle as PlainObject | undefined)?.completion?.mode === 'all-tasks-reviewed'
      ? ['本节点采用 all-tasks-reviewed 完成方式：只执行归属本节点的已登记 task；节点状态由全部 task 的 review 结果推导，不运行 node complete。']
      : []),
    ...(node.missingResources?.length ? ['必要资源缺失，请调整选择或补齐：' + node.missingResources.map((i: PlainObject) => i.name).join('、')] : []),
    ...((node.dependsOn ?? []).flatMap((id: string) => {
      const result = ledger.nodes.find(item => item.id === id)?.result;
      return result ? [id + ' 结论：' + JSON.stringify(result)] : [];
    })),
    ...(typeof node.instructions === 'string' && node.instructions.trim() ? [resolvedText(context, node, node.instructions)] : []),
  ];
  const presentationLines = node.presentation === 'compact'
    ? [
        '',
        '## 对话展示方式',
        'compact：采用简洁展示。此卡仍是完整执行上下文，照常读取并执行；聊天窗只简要说明节点名称和当前目标，不粘贴整张卡。human 节点仍必须展示当前生效的问题和选项并等待回答；action 节点仍必须展示必要的操作预览、确认和执行结果。',
      ]
    : node.presentation === 'full'
      ? [
          '',
          '## 对话展示方式',
          'full：仅在本节点首次进入时，将完整执行卡展示到聊天窗一次。human 节点将当前生效的问题和选项自然展示一次，不在其他区块重复；action 节点展示操作预览、确认点和实际结果。',
        ]
      : [];
  const lines = [
    `# 节点执行输入：${node.name ?? node.id} (${node.id})`,
    '',
    `- 需求：${ledger.title ?? context.designId} (${context.designId})`,
    `- 流程：${context.flowName}`,
    `- 节点类型：${node.type}`,
    ...(execution.mode ? [`- 执行方式：${execution.mode === 'subagent' ? '子代理' : '内联'}`] : []),
    ...(execution.parallel === true && group ? [`- 并行组：${group}${peers.length ? `；同时执行：${peers.join('、')}` : ''}`] : []),
    ...presentationLines,
    '',
    ...(instructionLines.length ? ['', '## 节点指令', ...instructionLines] : []),
    ...(typeof node.prompt === 'string' ? ['', '## 确认问题', resolvedText(context, node, node.prompt)] : []),
    ...(dependencyInputs.length ? [
      '',
      '## 上游产物（按需查阅；dependsOn 仅控制流程先后）',
      ...dependencyInputs.map(input => `- ${input.nodeId} (${input.artifact})${input.detail ? `：${input.detail}` : input.paths.length ? `：${input.paths.join('、')}` : '：未声明文件产出'}`),
    ] : []),
    ...(referenceInputs.length ? [
      '',
      '## 补充参考（references，按需查阅）',
      ...referenceInputs.map(input => `- ${input.nodeId} (${input.artifact})${input.detail ? `：${input.detail}` : input.paths.length ? `：${input.paths.join('、')}` : '：未声明文件产出'}`),
    ] : []),
    ...(otherInputs.length ? [
      '',
      '## 其他声明输入',
      ...otherInputs.map(input => `- ${input.nodeId} (${input.artifact})${input.detail ? `：${input.detail}` : input.paths.length ? `：${input.paths.join('、')}` : '：未声明文件产出'}`),
    ] : []),
    ...(!inputs.length ? ['', '## 前置输入与参考材料', '- 无声明'] : []),
    ...((Array.isArray(node.sources) && node.sources.length) || (Array.isArray(node.source) && node.source.length)
      ? ['', '## 来源要求', '```json', JSON.stringify(resolveStructured(context, node, node.sources ?? node.source), null, 2), '```']
      : []),
    ...(Array.isArray(node.commands) && node.commands.length ? ['', '## 必须执行的命令', ...node.commands.map((command: string) => `- ${command}`)] : []),
    '',
    ...inputLines,
    ...(missingQuestionInput ? [] : [
      '',
      '## 可用资源（按声明顺序）',
      ...(resourceChoices.length
        ? resourceChoices.map(item => `- ${item.id}：${item.kind} ${item.name}${item.detail ? `（${item.detail}）` : ''}`)
        : ['- 无声明']),
    ]),
    '',
    '## 预期产出',
    ...(outputs.length ? outputs.map(item => `- ${item.file}${item.template ? `（模板：${item.template}）` : ''}`) : ['- 无文件产出']),
    ...(tasks.length ? ['', '## 归属任务', ...tasks.map(task => `- ${task.id}（${task.status}）：${task.title}；任务说明 ${task.task ?? '见账本'}；结果 ${task.resultFile}`)] : []),
    '',
    '按本节点指令执行；缺少资料或能力时明确报告，不得猜测。',
  ];
  return lines.join('\n');
}
