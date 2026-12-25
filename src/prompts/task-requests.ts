import type { UserInteractionCapability, UserInteractionQuestion, UserInteractionRequest } from '../adapters/contract.js';
import type { PlainObject } from '../project/config/index.js';
import { ACTION_IDS } from '../actions/registry.js';

const REWORKABLE_STATUSES = new Set(['running', 'completed', 'reviewed']);

function isRecord(value: unknown): value is PlainObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function eventRoutes(node: PlainObject, event: string, intentId?: string): PlainObject[] {
  const lifecycle = isRecord(node.lifecycle) ? node.lifecycle : undefined;
  const routing = Array.isArray(lifecycle?.routing) ? lifecycle.routing.filter(isRecord) : [];
  return routing.filter(route => isRecord(route.on)
    && route.on.event === event
    && (intentId === undefined || route.on.id === intentId));
}

function routeValues(routes: PlainObject[], fieldId: string): Set<string> {
  const key = `answers.${fieldId}`;
  return new Set(routes.flatMap(route => isRecord(route.when) && Object.hasOwn(route.when, key)
    ? [route.when[key]].flat().filter((value): value is string => typeof value === 'string')
    : []));
}

function questionFor(interaction: PlainObject, eligibleTasks: PlainObject[], routes: PlainObject[]): UserInteractionQuestion | undefined {
  const options = interaction.source === 'ledger.tasks'
    ? eligibleTasks.map(task => ({ value: String(task.id), label: `${String(task.title ?? task.id)} (${String(task.id)})` }))
    : Array.isArray(interaction.options)
      ? interaction.options.map((option: PlainObject) => ({
        value: String(option.value),
        label: String(option.label),
        ...(typeof option.description === 'string' ? { description: option.description } : {}),
      }))
      : undefined;
  if (interaction.source === 'ledger.tasks' && !eligibleTasks.length) return undefined;
  const routedValues = routeValues(routes, String(interaction.id));
  const visibleOptions = options && routedValues.size
    ? options.filter(option => routedValues.has(option.value))
    : options;
  if (visibleOptions && !visibleOptions.length) return undefined;
  return {
    id: String(interaction.id),
    type: interaction.type as UserInteractionQuestion['type'],
    label: String(interaction.label),
    required: interaction.required !== false,
    ...(typeof interaction.help === 'string' ? { help: interaction.help } : {}),
    ...(typeof interaction.placeholder === 'string' ? { placeholder: interaction.placeholder } : {}),
    ...(visibleOptions?.length ? { options: visibleOptions } : {}),
  };
}

function answerGroups(interactions: PlainObject[], eligibleTasks: PlainObject[], routes: PlainObject[]): { condition?: PlainObject; questions: UserInteractionQuestion[] }[] {
  const groups = new Map<string, { condition?: PlainObject; interactions: PlainObject[] }>();
  for (const interaction of interactions) {
    const condition = isRecord(interaction.when) ? interaction.when : undefined;
    const key = JSON.stringify(condition ?? {});
    const group = groups.get(key) ?? { condition, interactions: [] };
    group.interactions.push(interaction);
    groups.set(key, group);
  }
  return [...groups.values()].map(group => ({
    ...(group.condition ? { condition: group.condition } : {}),
    questions: group.interactions
      .map(interaction => questionFor(interaction, eligibleTasks, routes))
      .filter((question): question is UserInteractionQuestion => Boolean(question)),
  })).filter(group => group.questions.length);
}

function interactionRequest(node: PlainObject, questions: UserInteractionQuestion[]): UserInteractionRequest {
  return {
    title: String(node.name ?? node.id),
    prompt: '用户已提出与当前编码范围有关的修改；只补问尚不明确的信息，不要要求用户重复原请求。',
    questions,
  };
}

function actionInstructions(input: {
  node: PlainObject;
  designId: string;
  routes: PlainObject[];
  sourceTaskId?: string;
  runId?: string;
}): string[] {
  const actions = new Set(input.routes.map(route => isRecord(route.then) ? route.then.action : undefined));
  const sourceFlags = input.sourceTaskId && input.runId
    ? ` --source-task ${input.sourceTaskId} --run-id ${input.runId}`
    : '';
  const lines: string[] = [];
  if (actions.has(ACTION_IDS.taskDispatch)) {
    const sourceId = input.routes.find(route => isRecord(route.on) && route.on.event === 'task-ready')?.on?.id;
    lines.push(input.sourceTaskId
      ? '- task.dispatch 由主 Agent 处理；子代理不得派发其他任务。'
      : `- task-ready（来源 ID：${String(sourceId ?? '缺失')}）→ task.dispatch：对 CLI 调度器返回的每个就绪任务执行 lm-spec task dispatch <taskId>；先确认依赖已 review，不自行扩大并行范围。`);
  }
  if (actions.has(ACTION_IDS.taskRework)) {
    lines.push(
      `- user-intent → task.rework：对每个选中的 task 执行 lm-spec task request add --kind user-rework --target-task <taskId> --node ${String(input.node.id)} --content "<用户原始请求>" --design ${input.designId}${sourceFlags}。`,
      '- 主 Agent 对每条 request 执行 `lm-spec task request apply <requestId>`，再按 CLI 返回提示交接原 task；保留 taskId。运行中的子代理在安全检查点暂停，不能并发重派。',
    );
  }
  if (actions.has(ACTION_IDS.taskCreate)) {
    lines.push(
      `- user-intent → task.create：先执行 lm-spec task request add --kind user-addition --node ${String(input.node.id)} --content "<用户原始请求及可选补充>" --design ${input.designId}${sourceFlags} 暂存请求；主 Agent 先更新需求入口 index.md，再执行 lm-spec task add ${String(input.node.id)} --request <requestId> --title "..."[ --mode inline|subagent]。只有用户明确覆盖执行方式时才加 --mode；否则沿用节点默认方式。`,
      '- task.create 创建新的平铺 task 和任务文档，不改变已有 task 的状态；子代理只暂存请求并回报 requestId，不编辑共享文档或账本。',
    );
  }
  return lines;
}

/** Render declared task events, deferred user-intent interactions, and fixed CLI actions. */
export function renderTaskIntentPrompt(input: {
  node: PlainObject;
  designId: string;
  tasks?: PlainObject[];
  capability?: UserInteractionCapability;
  sourceTaskId?: string;
  runId?: string;
}): string[] {
  const lifecycle = isRecord(input.node.lifecycle) ? input.node.lifecycle : undefined;
  const intents = Array.isArray(lifecycle?.userIntents) ? lifecycle.userIntents.filter(isRecord) : [];
  const taskReadyRoutes = eventRoutes(input.node, 'task-ready');
  if (!intents.length && !taskReadyRoutes.length) return [];

  const eligibleTasks = (input.tasks ?? []).filter(task => task.nodeId === input.node.id
    && REWORKABLE_STATUSES.has(String(task.status)));
  const lines = [
    '',
    '## 任务事件与用户意图',
    '只在对应事件发生时处理；节点开始时不主动提出意图交互。用户原话已经明确类别、目标或补充信息时直接采用，不重复询问。结构化交互通过当前适配器可用的原生 API 展示；API 不可用或无法表达字段时，用一条语言提示展示同一组问题。',
  ];

  for (const intent of intents) {
    const intentId = String(intent.id);
    const routes = eventRoutes(input.node, 'user-intent', intentId);
    const activeRoutes = routes.filter(route => isRecord(route.then)
      && (route.then.action !== ACTION_IDS.taskRework || eligibleTasks.length > 0));
    if (!activeRoutes.length) continue;
    const interactions = Array.isArray(intent.interactions) ? intent.interactions.filter(isRecord) : [];
    const groups = answerGroups(interactions, eligibleTasks, activeRoutes);
    lines.push('', `### ${intentId}: ${String(intent.trigger).trim()}`);
    if (!eligibleTasks.length && routes.some(route => isRecord(route.then) && route.then.action === ACTION_IDS.taskRework)) {
      lines.push('当前节点没有可返工的运行中、已提交或已审查任务，因此隐藏返工选项。');
    }
    lines.push('用户消息未给出某个必需答案时，才询问该字段；按交互条件逐轮提问，不展示未激活分支。');
    for (const group of groups) {
      const requestData = interactionRequest(input.node, group.questions);
      lines.push('', group.condition ? `条件问题（when: ${JSON.stringify(group.condition)}）` : '初始问题');
      lines.push('交互请求：', '```json', JSON.stringify(requestData), '```');
      const native = input.capability?.prepare(requestData) ?? null;
      if (native) {
        lines.push(`原生交互调用：${native.tool}`, '```json', JSON.stringify(native), '```');
      } else {
        lines.push('若当前会话没有可用的原生提问 API，则用一条语言提示展示本组问题与选项，收齐后继续。');
      }
    }
    lines.push('', '路由：', '```yaml', ...activeRoutes.map(route => `- ${JSON.stringify(route)}`), '```');
    lines.push(...actionInstructions({
      node: input.node,
      designId: input.designId,
      routes: activeRoutes,
      sourceTaskId: input.sourceTaskId,
      runId: input.runId,
    }));
  }

  if (taskReadyRoutes.length && !input.sourceTaskId) {
    const sourceIds = taskReadyRoutes.map(route => isRecord(route.on) ? String(route.on.id ?? 'missing') : 'missing');
    lines.push('', `### task-ready（来源 ID：${sourceIds.join(', ')}）→ task.dispatch`, '- 调度器报告有可执行 task 时，按此固定动作派发；依赖、执行方式和并行范围仍由任务账本决定。');
  }
  return lines;
}
