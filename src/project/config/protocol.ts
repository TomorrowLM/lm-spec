import type { FlowDefinition, PlainObject } from './types.ts';
import { ACTION_IDS, isTaskAction, NODE_ACTION_IDS, normalizeNodeTransitionAction } from '../../actions/registry.js';

export function selectionFor(items: PlainObject[], mode: string, inputs: PlainObject[]) {
  return {
    mode,
    inputs,
    order: items.map((i) => i.type + ':' + i.name),
    skills: items.filter((i) => i.type === 'skill').map(({ type, ...skill }) => skill),
    mcp: items.filter((i) => i.type === 'mcp').map(({ type, name, ...entry }) => ({ server: name, ...entry })),
    tools: items.filter((i) => i.type === 'tool').map((i) => i.name),
  };
}

const INTERACTION_TYPES = new Set(['confirm', 'select', 'multiSelect', 'text', 'textarea', 'number', 'file']);

function validateRequestInteractions(requestId: string, interactions: unknown, fail: (message: string) => never): Map<string, PlainObject> {
  if (!Array.isArray(interactions) || !interactions.length) fail(`请求 ${requestId} 的 interactions 必须是非空列表`);
  const fields = new Map<string, PlainObject>();
  for (const candidate of interactions as PlainObject[]) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) fail(`请求 ${requestId} 的 interaction 必须是对象`);
    const field = candidate;
    if (typeof field.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(field.id) || fields.has(field.id)) {
      fail(`请求 ${requestId} 的 interaction.id 必须唯一`);
    }
    if (!INTERACTION_TYPES.has(field.type) || typeof field.label !== 'string' || !field.label.trim()) {
      fail(`请求 ${requestId} 的 interaction 类型或 label 无效`);
    }
    if (field.required !== undefined && typeof field.required !== 'boolean') fail(`请求 ${requestId} 的 interaction.required 必须是布尔值`);
    if (field.source !== undefined && (field.source !== 'ledger.tasks' || field.type !== 'multiSelect')) {
      fail(`请求 ${requestId} 只支持 multiSelect source: ledger.tasks`);
    }
    if (['select', 'multiSelect'].includes(field.type) && field.source !== 'ledger.tasks') {
      if (!Array.isArray(field.options) || !field.options.length) fail(`请求 ${requestId} 的选择项必须声明 options`);
    }
    if (field.options !== undefined) {
      if (!Array.isArray(field.options)) fail(`请求 ${requestId} 的 interaction.options 必须是列表`);
      const values = new Set<string>();
      for (const option of field.options as PlainObject[]) {
        if (!option || typeof option !== 'object' || Array.isArray(option)
          || typeof option.value !== 'string' || !option.value
          || typeof option.label !== 'string' || !option.label.trim()
          || values.has(option.value)) fail(`请求 ${requestId} 的 interaction.options 无效或含重复 value`);
        values.add(option.value);
      }
    }
    if (field.when !== undefined) {
      if (!field.when || typeof field.when !== 'object' || Array.isArray(field.when) || !Object.keys(field.when).length) {
        fail(`请求 ${requestId} 的 interaction.when 无效`);
      }
      for (const [key, rawValues] of Object.entries(field.when)) {
        const match = /^answers\.([A-Za-z][A-Za-z0-9_-]*)$/.exec(key);
        if (!match || !fields.has(match[1])) fail(`请求 ${requestId} 的 interaction.when 必须引用此前定义的答案`);
        const source = fields.get(match[1])!;
        const values = Array.isArray(rawValues) ? rawValues : [rawValues];
        if (!values.length || source.type !== 'select' || !Array.isArray(source.options)
          || values.some(value => !source.options.some((option: PlainObject) => option.value === value))) {
          fail(`请求 ${requestId} 的 interaction.when 值必须来自此前 select interaction 的 options`);
        }
      }
    }
    fields.set(field.id, field);
  }
  return fields;
}

function validateUserIntents(node: PlainObject, intents: unknown, fail: (message: string) => never): Map<string, Map<string, PlainObject>> {
  if (!Array.isArray(intents)) fail('lifecycle.userIntents 必须是列表');
  if (node.type !== 'agent') {
    fail('lifecycle.userIntents 只适用于 agent 节点');
  }
  const intentFields = new Map<string, Map<string, PlainObject>>();
  for (const intent of intents as PlainObject[]) {
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)) fail('lifecycle.userIntents 项必须是对象');
    if (typeof intent.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(intent.id) || intentFields.has(intent.id)) {
      fail('lifecycle.userIntents.id 必须是唯一名称');
    }
    if (Object.keys(intent).some(key => !['id', 'trigger', 'interactions'].includes(key))) {
      fail(`lifecycle.userIntents ${intent.id} 只支持 id、文字 trigger 和 interactions`);
    }
    if (typeof intent.trigger !== 'string' || !intent.trigger.trim()) fail(`lifecycle.userIntents ${intent.id} 的 trigger 必须是非空文字`);
    intentFields.set(intent.id, validateRequestInteractions(intent.id, intent.interactions, fail));
  }
  return intentFields;
}

function validateIntentRouteWhen(intentId: string, when: unknown, fields: Map<string, PlainObject>, fail: (message: string) => never): void {
  if (!when || typeof when !== 'object' || Array.isArray(when) || !Object.keys(when).length) fail(`意图 ${intentId} 的 routing.when 无效`);
  for (const [key, rawValues] of Object.entries(when as PlainObject)) {
    const match = /^answers\.([A-Za-z][A-Za-z0-9_-]*)$/.exec(key);
    const field = match ? fields.get(match[1]) : undefined;
    const values = Array.isArray(rawValues) ? rawValues : [rawValues];
    if (!values.length || !field || field.type !== 'select' || !Array.isArray(field.options)
      || values.some(value => !field.options.some((option: PlainObject) => option.value === value))) {
      fail(`意图 ${intentId} 的 routing.when 必须引用合法的 select interaction 答案`);
    }
  }
}

interface TaskRegistrationSource { sourceNodeId: string; targetNodeId: string; }
interface TaskReadySourceRef { node: PlainObject; sourceRouteId: string; }

function validateTaskRouting(
  node: PlainObject,
  routing: PlainObject[],
  intents: Map<string, Map<string, PlainObject>>,
  registrationSources: Map<string, TaskRegistrationSource>,
  taskReadySources: TaskReadySourceRef[],
  fail: (message: string) => never,
): void {
  const seen = new Set<string>();
  const intentRouteCounts = new Map([...intents.keys()].map(intentId => [intentId, 0]));
  const routedSelectValues = new Map<string, Set<string>>();
  let registerRoute: PlainObject | undefined;
  let taskReadyRouteCount = 0;

  for (const candidate of routing) {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) fail('lifecycle.routing 项必须是对象');
    const then = candidate.then;
    if (!then || typeof then !== 'object' || Array.isArray(then) || Object.keys(then).some(key => !['action', 'input', 'target'].includes(key))) {
      fail('lifecycle.routing.then 只支持 action、input 和 target');
    }

    if (then.action === ACTION_IDS.taskRegister) {
      if (Object.keys(candidate).some(key => !['id', 'trigger', 'then'].includes(key))) fail('task.register 路由只支持 id、文字 trigger 和 then');
      if (typeof candidate.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(candidate.id)) fail('task.register 必须声明有效的来源 id');
      if (registrationSources.has(candidate.id)) fail(`task.register 来源 id 重复：${candidate.id}`);
      if (node.type !== 'agent' || typeof candidate.trigger !== 'string' || !candidate.trigger.trim()) fail('task.register 需要 agent 节点和非空文字 trigger');
      if (registerRoute) fail('每个节点只能声明一条 task.register 路由');
      const input = then.input ?? {};
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(key => key !== 'targetNode')) {
        fail('task.register input 只支持 targetNode');
      }
      if (input.targetNode !== undefined && (typeof input.targetNode !== 'string' || !input.targetNode.trim())) fail('task.register input.targetNode 必须是节点 ID');
      registerRoute = candidate;
      registrationSources.set(candidate.id, { sourceNodeId: String(node.id), targetNodeId: String(input.targetNode ?? node.id) });
      node.taskRegistrationRouteId = candidate.id;
      node.taskSplit = true;
      if (input.targetNode !== undefined) node.taskTarget = input.targetNode;
      continue;
    }

    const on = candidate.on;
    if (on !== undefined) {
      if (Object.keys(candidate).some(key => !['on', 'when', 'then', 'trigger'].includes(key))) fail('lifecycle.routing 事件规则只支持 on、when、then 和文字 trigger');
      if (candidate.trigger !== undefined && (typeof candidate.trigger !== 'string' || !candidate.trigger.trim())) fail('routing.trigger 必须是非空文字');
      if (!on || typeof on !== 'object' || Array.isArray(on) || Object.keys(on).some(key => !['event', 'id'].includes(key))) {
        fail('lifecycle.routing.on 必须只包含 event 和 id');
      }
      const event = on.event;
      const sourceId = on.id;
      if (typeof sourceId !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(sourceId)) fail(`task-ready 或 user-intent 事件必须声明有效的来源 id：${String(event)}`);
      if (event === 'task-ready') {
        if (candidate.when !== undefined) fail('task-ready 事件不能声明 when');
        if (node.type !== 'agent') fail('task-ready 事件只适用于 agent 节点');
        taskReadyRouteCount++;
        if (taskReadyRouteCount > 1) fail('task-ready 事件只能声明一条路由');
        if (then.action !== ACTION_IDS.taskDispatch) fail('task-ready 事件只能路由到 task.dispatch');
        taskReadySources.push({ node, sourceRouteId: sourceId });
        node.taskSourceRouteId = sourceId;
        const input = then.input ?? {};
        if (!input || typeof input !== 'object' || Array.isArray(input)
          || Object.keys(input).some(key => !['selection', 'default', 'allowed'].includes(key))) fail('task.dispatch input 只支持 selection、default 和 allowed');
        if (then.input !== undefined) {
          if (input.selection !== 'per-task' || !Array.isArray(input.allowed) || !input.allowed.length
            || input.allowed.some((value: unknown) => !['inline', 'subagent'].includes(value as string))
            || new Set(input.allowed).size !== input.allowed.length) fail('task.dispatch 需要 selection: per-task 和唯一的 allowed 执行方式列表');
          const match = typeof input.default === 'string' ? /^answers\.([A-Za-z][A-Za-z0-9_-]*)$/.exec(input.default) : null;
          const interaction = match && Array.isArray(node.lifecycle?.start?.interactions)
            ? node.lifecycle.start.interactions.find((item: PlainObject) => item.id === match[1]) : undefined;
          if (!interaction || interaction.type !== 'select' || !Array.isArray(interaction.options)) fail('task.dispatch input.default 必须引用 lifecycle.start 的 select interaction');
          const optionValues = new Set(interaction.options.map((option: PlainObject) => option.value));
          if (input.allowed.some((value: string) => !optionValues.has(value))) fail('task.dispatch input.allowed 必须在默认执行方式交互中提供');
          node.taskExecutionPolicy = input;
        }
        node.taskExecution = true;
      } else if (event === 'user-intent') {
        const intentId = sourceId;
        if (typeof intentId !== 'string' || !intents.has(intentId)) fail('user-intent 事件必须引用本节点 lifecycle.userIntents 的 id');
        validateIntentRouteWhen(intentId, candidate.when, intents.get(intentId)!, fail);
        intentRouteCounts.set(intentId, (intentRouteCounts.get(intentId) ?? 0) + 1);
        for (const [answerRef, rawValues] of Object.entries(candidate.when as PlainObject)) {
          const interactionId = answerRef.slice('answers.'.length);
          const values = Array.isArray(rawValues) ? rawValues : [rawValues];
          const key = `${intentId}:${interactionId}`;
          const covered = routedSelectValues.get(key) ?? new Set<string>();
          for (const value of values) covered.add(value as string);
          routedSelectValues.set(key, covered);
        }
        const fields = intents.get(intentId)!;
        if (then.action !== ACTION_IDS.taskRework && then.action !== ACTION_IDS.taskCreate) fail('user-intent 事件只能路由到 task.rework 或 task.create');
        const input = then.input ?? {};
        if (!input || typeof input !== 'object' || Array.isArray(input)) fail('user-intent routing then.input 必须是对象');
        const key = JSON.stringify([event, intentId, candidate.when ?? {}]);
        if (seen.has(key)) fail(`user intent ${intentId} 的 routing.when 不能重复`);
        seen.add(key);
        if (then.action === ACTION_IDS.taskRework) {
          if (Object.keys(input).length !== 1 || input.taskIds !== 'answers.taskIds') fail('task.rework 需要 input.taskIds: answers.taskIds');
          const target = fields.get('taskIds');
          if (!target || target.type !== 'multiSelect' || target.source !== 'ledger.tasks') fail(`user intent ${intentId} 的 task.rework 必须引用 ledger.tasks 多选项`);
        } else {
          if (Object.keys(input).some(keyName => !['brief', 'execution'].includes(keyName))) fail('task.create input 只支持 brief 和 execution');
          for (const [name, fieldRef] of Object.entries(input)) {
            const match = typeof fieldRef === 'string' ? /^answers\.([A-Za-z][A-Za-z0-9_-]*)$/.exec(fieldRef) : null;
            const field = match ? fields.get(match[1]) : undefined;
            const allowedTypes = name === 'brief' ? ['text', 'textarea'] : ['select'];
            if (!field || !allowedTypes.includes(field.type)) fail(`task.create input.${name} 必须引用适用的 userIntents interaction`);
            if (name === 'execution' && field.options.some((option: PlainObject) => !['inline', 'subagent'].includes(option.value))) {
              fail('task.create input.execution 只支持 inline 和 subagent');
            }
          }
        }
      } else {
        fail('lifecycle.routing.on.event 只支持 task-ready 或 user-intent');
      }
      continue;
    }

    if (isTaskAction(then.action)) fail(`任务 action ${String(then.action)} 必须使用对应的 routing 触发结构`);
    if (Object.keys(candidate).some(key => !['when', 'then'].includes(key))) fail('lifecycle.routing 节点流转规则只支持 when 和 then');
    const normalized = normalizeNodeTransitionAction(then.action);
    if (!normalized) fail('lifecycle.routing.then.action 无效');
    if (then.input !== undefined) fail('节点流转 action 不接受 input');
  }

  for (const [intentId, fields] of intents) {
    if (!intentRouteCounts.get(intentId)) fail(`用户意图 ${intentId} 必须由 lifecycle.routing 的 user-intent 事件处理`);
    for (const [interactionId, field] of fields) {
      const covered = routedSelectValues.get(`${intentId}:${interactionId}`);
      if (field.type === 'select' && covered && Array.isArray(field.options)
        && field.options.some((option: PlainObject) => !covered.has(option.value))) {
        fail(`用户意图 ${intentId} 的 routing 必须覆盖 interaction ${interactionId} 的全部选择值`);
      }
    }
  }
}

// 只生成内部执行字段。模板和执行缓存保留同一份公开协议。
export function compileProtocol(flow: FlowDefinition, config?: PlainObject) {
  if (flow.version !== 2) throw Error(`流程 ${flow.name ?? ''} 只支持 version: 2`);
  const nodes = new Map(flow.nodes.map((n) => [n.id, n]));
  const registrationSources = new Map<string, TaskRegistrationSource>();
  const taskReadySources: TaskReadySourceRef[] = [];
  for (const node of flow.nodes) {
    const fail = (why: string): never => {
      throw Error('节点 ' + node.id + ' ' + why);
    };
    if (!['human', 'agent', 'code-check', 'action'].includes(node.type)) fail('类型无效');
    if (node.lifecycle !== undefined) {
      if (!node.lifecycle || typeof node.lifecycle !== 'object' || Array.isArray(node.lifecycle)) fail('lifecycle 必须是对象');
      const lifecycle = node.lifecycle as PlainObject;
      const allowedSections = ['start', 'completion', 'routing', 'userIntents'];
      if (Object.keys(lifecycle).some(key => !allowedSections.includes(key))) fail('lifecycle 包含未知阶段');
      const start = lifecycle.start ?? {};
      if (!start || typeof start !== 'object' || Array.isArray(start) || Object.keys(start).some(key => key !== 'interactions')) fail('lifecycle.start 只支持 interactions');
      const interactions = start.interactions ?? [];
      if (!Array.isArray(interactions)) fail('lifecycle.start.interactions 必须是列表');
      const intentFields = lifecycle.userIntents !== undefined
        ? validateUserIntents(node, lifecycle.userIntents, fail)
        : new Map<string, Map<string, PlainObject>>();
      const routing = lifecycle.routing ?? [];
      if (!Array.isArray(routing)) fail('lifecycle.routing 必须是列表');
      validateTaskRouting(node, routing as PlainObject[], intentFields, registrationSources, taskReadySources, fail);
      const nodeRoutes = routing.filter((route: unknown) => {
        if (!route || typeof route !== 'object' || Array.isArray(route)) return true;
        const then = (route as PlainObject).then;
        return !then || typeof then !== 'object' || Array.isArray(then) || !isTaskAction(then.action);
      }).map((route: unknown) => {
        if (!route || typeof route !== 'object' || Array.isArray(route)) fail('lifecycle.routing 项必须是对象');
        const candidate = route as PlainObject;
        if (Object.keys(candidate).some(key => !['when', 'then'].includes(key))) fail('lifecycle.routing 只支持 when 和 then');
        if (!candidate.then || typeof candidate.then !== 'object' || Array.isArray(candidate.then)
          || Object.keys(candidate.then).some(key => !['action', 'target'].includes(key))) {
          fail('lifecycle.routing.then 只支持 action 和 target');
        }
        const action = normalizeNodeTransitionAction(candidate.then.action);
        if (!action) fail('lifecycle.routing.then.action 无效');
        return { when: candidate.when, action, ...(candidate.then.target !== undefined ? { target: candidate.then.target } : {}) };
      });
      if (node.interactions !== undefined || node.tasks !== undefined || node.transitions !== undefined) fail('lifecycle 不能与顶层 interactions、tasks、transitions 混用');
      node.interactions = interactions;
      node.transitions = nodeRoutes;
      const completion = lifecycle.completion;
      if (completion !== undefined) {
        if (!completion || typeof completion !== 'object' || Array.isArray(completion) || !['user-explicit', 'all-tasks-reviewed'].includes(completion.mode)) fail('lifecycle.completion.mode 无效');
        if (completion.mode === 'user-explicit' && !['agent', 'code-check'].includes(node.type)) fail('user-explicit 只适用于 agent 或 code-check 节点');
        if (completion.mode === 'all-tasks-reviewed' && node.taskExecution !== true) fail('all-tasks-reviewed 只适用于包含 task.dispatch action 的节点');
      }
    }
    if (node.presentation !== undefined && !['auto', 'compact', 'full'].includes(node.presentation))
      fail('presentation 必须是 auto、compact 或 full');
    if (node.type === 'action' ? !NODE_ACTION_IDS.has(String(node.action)) : node.action !== undefined)
      fail('未知或不适用的 action');
    for (const key of ['references', 'interactions', 'transitions', 'dependsOn']) {
      if (node[key] !== undefined && !Array.isArray(node[key])) fail(key + ' 必须是列表');
    }
    if (node.transitions?.length && (node.type === 'action' || node.taskExecution === true))
      fail('此节点的结论由专用命令管理，不支持 transitions');
    if (node.type === 'human' && !node.interactions?.length) fail('需要 interactions');
    const ancestors = new Set<string>();
    function visit(id: string) {
      if (ancestors.has(id)) return;
      ancestors.add(id);
      for (const dep of nodes.get(id)?.dependsOn ?? []) visit(dep);
    }
    for (const dep of node.dependsOn ?? []) visit(dep);
    for (const ref of node.references ?? []) if (!ancestors.has(ref)) fail('references 必须指向上游节点 ' + ref);
    node.inputs = [...new Set<string>([...(node.dependsOn ?? []), ...(node.references ?? [])])].map((id) => {
      const src = nodes.get(id);
      const artifact =
        src?.type === 'human'
          ? 'decision'
          : src?.taskExecution === true || (src?.taskSplit === true && src?.taskTarget === undefined)
          ? 'results'
          : src?.outputs?.length
          ? 'outputs'
          : 'conversation';
      return { node: id, artifact };
    });
    const items = node.resources?.items ?? [];
    if (
      node.resources &&
      (!Array.isArray(node.resources.items) || !['choose', 'none', 'all'].includes(node.resources.mode))
    )
      fail('resources 格式无效');
    for (const item of items) {
      if (
        !['skill', 'tool', 'mcp'].includes(item.type) ||
        typeof item.name !== 'string' ||
        !item.name.trim() ||
        (item.required !== undefined && typeof item.required !== 'boolean')
      )
        fail('资源格式无效');
    }
    const ids = new Set((node.interactions ?? []).map((i: PlainObject) => i.id));
    for (const i of node.interactions ?? []) {
      if (i.when && Object.hasOwn(i.when, 'answers.' + i.id)) fail('交互条件不能依赖自身');
      if (i.id === 'resources' || (i.source && (i.source !== 'ledger.tasks' || i.type !== 'multiSelect')))
        fail('交互配置无效');
    }
    for (const t of node.transitions ?? []) {
      if (!['complete', 'pause', 'retry', 'rework'].includes(t.action) || !t.when) fail('流转规则无效');
      if (t.action === 'retry') {
        if (!ancestors.has(t.target) || !['agent', 'code-check'].includes(nodes.get(t.target)?.type) || nodes.get(t.target)?.taskSplit || nodes.get(t.target)?.taskExecution)
          fail('retry 只支持上游非 task 的 agent 或 code-check 阶段节点');
      } else if (t.action === 'rework' && t.target !== undefined) {
        const target = nodes.get(t.target);
        const isTaskExecution = target?.taskExecution === true;
        if (!ancestors.has(t.target) || target?.type !== 'agent' || !isTaskExecution)
          fail('rework target 必须指向当前节点上游的编码 task 执行节点');
      } else if (t.target !== undefined) {
        fail('只有 retry 或带编码目标的 rework 可以声明 target');
      }
      if (t.action === 'complete' && [t.when['result.status']].flat().includes('partial')) {
        const consumers = flow.nodes.filter((n) => n.dependsOn?.includes(node.id));
        if (!consumers.length || consumers.some((n) => n.type !== 'human')) fail('partial 必须转人工确认');
      }
    }
    for (const entry of [...items, ...(node.interactions ?? []), ...(node.transitions ?? [])]) {
      if (entry.when === undefined) continue;
      if (
        !entry.when ||
        typeof entry.when !== 'object' ||
        Array.isArray(entry.when) ||
        !Object.keys(entry.when).length
      )
        fail('when 条件无效');
      for (const [key, value] of Object.entries(entry.when)) {
        const [scope, field, sub, name] = key.split('.');
        if (['answers', 'result'].includes(scope) && key.split('.').length !== 2) fail('条件字段路径无效 ' + key);
        if (
          scope === 'nodes' &&
          (key.split('.').length !== 4 ||
            (!nodes.get(field)?.interactions?.some((q: PlainObject) => q.id === name) && name !== 'resources'))
        )
          fail('上游交互字段无效 ' + key);
        if (
          !field ||
          !['answers', 'result', 'nodes', 'config', 'output'].includes(scope) ||
          (scope === 'answers' && field !== 'resources' && !ids.has(field)) ||
          (scope === 'nodes' && (!ancestors.has(field) || sub !== 'answers' || !name)) ||
          (scope === 'result' && (!['agent', 'code-check'].includes(node.type) || !entry.action)) ||
          ![value].flat().length ||
          [value].flat().some((v) => !['string', 'boolean', 'number'].includes(typeof v))
        )
          fail('when 条件无效 ' + key);
        if (config && ['config', 'output'].includes(scope)) {
          const path = scope === 'config' ? key.split('.').slice(1) : key.split('.');
          const current = path.reduce((v: any, k) => (v && Object.hasOwn(v, k) ? v[k] : undefined), config);
          if (!['boolean', 'string', 'number'].includes(typeof current)) fail('条件配置缺失或非标量 ' + key);
          (node.conditionValues ??= {})[key] = current;
        }
      }
    }
    node.userInputs = node.interactions ?? [];
    if (node.resources || node.type === 'agent' || node.type === 'code-check')
      node.resourceSelection = selectionFor(items, node.resources?.mode ?? 'all', node.userInputs);
  }
  const usedTaskSources = new Set<string>();
  for (const ref of taskReadySources) {
    if (usedTaskSources.has(ref.sourceRouteId)) throw Error(`task-ready 来源 id 只能被一个执行节点引用：${ref.sourceRouteId}`);
    usedTaskSources.add(ref.sourceRouteId);
    const source = registrationSources.get(ref.sourceRouteId);
    if (!source) throw Error(`task-ready 来源 id ${ref.sourceRouteId} 没有对应的 task.register 来源`);
    if (source.targetNodeId !== ref.node.id) throw Error(`task-ready 来源 id ${ref.sourceRouteId} 指向 ${source.targetNodeId}，与当前执行节点 ${ref.node.id} 不匹配`);
  }
}

/** Reconcile config overrides without losing item order, conditional rules or required flags. */
export function reconcile(node: PlainObject, selection: PlainObject) {
  const original: PlainObject[] = node.resources?.items ?? [];
  const old = new Map(original.map((i) => [i.type + ':' + i.name, i]));
  const items = selection.order.map((id: string) => {
    const [type, ...rest] = id.split(':');
    const name = rest.join(':');
    const extra =
      type === 'skill'
        ? selection.skills.find((s: any) => s.name === name)
        : type === 'mcp'
        ? selection.mcp.find((m: any) => m.server === name)
        : {};
    const { server, ...metadata } = extra ?? {};
    return { type, name, ...old.get(id), ...metadata };
  });
  const missingResources =
    node.missingResources ??
    original
      .filter((i) => i.required && !selection.order.includes(i.type + ':' + i.name))
      .map(({ type, name, when }) => ({ type, name, ...(when ? { when } : {}) }));
  const interactions = (node.interactions ?? []).filter(
    (q: PlainObject) =>
      !q.when?.['answers.resources'] ||
      [q.when['answers.resources']].flat().some((id) => selection.order.includes(id))
  );
  return {
    ...(items.length || node.resources ? { resources: { mode: selection.mode, items } } : {}),
    ...(missingResources.length ? { missingResources } : {}),
    ...(node.interactions ? { interactions } : {}),
    userInputs: interactions,
  };
}
