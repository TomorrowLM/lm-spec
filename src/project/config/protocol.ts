import type { FlowDefinition, PlainObject } from './types.ts';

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

// 只生成内部执行字段。模板和执行缓存保留同一份公开协议。
export function compileProtocol(flow: FlowDefinition, config?: PlainObject) {
  if (flow.version !== 2) throw Error(`流程 ${flow.name ?? ''} 只支持 version: 2`);
  const nodes = new Map(flow.nodes.map((n) => [n.id, n]));
  for (const node of flow.nodes) {
    const fail = (why: string): never => {
      throw Error('节点 ' + node.id + ' ' + why);
    };
    if (!['human', 'agent', 'action'].includes(node.type)) fail('类型无效');
    if (node.lifecycle !== undefined) {
      if (!node.lifecycle || typeof node.lifecycle !== 'object' || Array.isArray(node.lifecycle)) fail('lifecycle 必须是对象');
      const lifecycle = node.lifecycle as PlainObject;
      const allowedSections = ['start', 'tasks', 'completion', 'routing'];
      if (Object.keys(lifecycle).some(key => !allowedSections.includes(key))) fail('lifecycle 包含未知阶段');
      const start = lifecycle.start ?? {};
      if (!start || typeof start !== 'object' || Array.isArray(start) || Object.keys(start).some(key => key !== 'interactions')) fail('lifecycle.start 只支持 interactions');
      const interactions = start.interactions ?? [];
      if (!Array.isArray(interactions)) fail('lifecycle.start.interactions 必须是列表');
      const tasks = lifecycle.tasks;
      if (tasks !== undefined && (!tasks || typeof tasks !== 'object' || Array.isArray(tasks))) fail('lifecycle.tasks 必须是对象');
      const routing = lifecycle.routing ?? [];
      if (!Array.isArray(routing)) fail('lifecycle.routing 必须是列表');
      if (node.interactions !== undefined || node.tasks !== undefined || node.transitions !== undefined) fail('lifecycle 不能与顶层 interactions、tasks、transitions 混用');
      node.interactions = interactions;
      if (tasks !== undefined) node.tasks = tasks;
      node.transitions = routing;
      const completion = lifecycle.completion;
      if (completion !== undefined) {
        if (!completion || typeof completion !== 'object' || Array.isArray(completion) || !['user-explicit', 'all-tasks-reviewed'].includes(completion.mode)) fail('lifecycle.completion.mode 无效');
        if (completion.mode === 'user-explicit' && node.type !== 'agent') fail('user-explicit 只适用于 agent 节点');
        if (completion.mode === 'all-tasks-reviewed' && !((tasks as PlainObject | undefined)?.mode === 'execute' || ((tasks as PlainObject | undefined)?.mode === 'plan' && !(tasks as PlainObject | undefined)?.target))) fail('all-tasks-reviewed 只适用于由 task 审查推导完成状态的节点');
      }
    }
    if (node.presentation !== undefined && !['auto', 'compact', 'full'].includes(node.presentation))
      fail('presentation 必须是 auto、compact 或 full');
    if (node.type === 'action' ? node.action !== 'guide.sync' : node.action !== undefined)
      fail('未知或不适用的 action');
    for (const key of ['references', 'interactions', 'transitions', 'dependsOn']) {
      if (node[key] !== undefined && !Array.isArray(node[key])) fail(key + ' 必须是列表');
    }
    if (node.transitions?.length && (node.type === 'action' || (node.tasks && !node.tasks.target)))
      fail('此节点的结论由专用命令管理，不支持 transitions');
    if (node.type === 'human' && !node.interactions?.length) fail('需要 interactions');
    if (node.tasks) {
      const { mode, target, executionModeRequired } = node.tasks;
      if (node.type !== 'agent' || !['plan', 'execute'].includes(mode)) fail('tasks.mode 无效');
      if (mode === 'plan') Object.assign(node, { taskSplit: true, taskTarget: target, executionModeRequired });
      else if (target || executionModeRequired) fail('执行节点不能指定规划参数');
      else node.taskExecution = true;
      const taskExecution = node.tasks.execution;
      if (taskExecution !== undefined) {
        if (!(mode === 'execute' || (mode === 'plan' && !target)) || !taskExecution || typeof taskExecution !== 'object' || Array.isArray(taskExecution)) fail('tasks.execution 只适用于任务执行节点');
        if (taskExecution.selection !== 'per-task' || !Array.isArray(taskExecution.allowed) || !taskExecution.allowed.length || taskExecution.allowed.some((value: unknown) => !['inline', 'subagent'].includes(value as string)) || new Set(taskExecution.allowed).size !== taskExecution.allowed.length) fail('tasks.execution 需要 selection: per-task 和唯一的 allowed 执行方式列表');
        const match = typeof taskExecution.default === 'string' ? /^\{answers\.([A-Za-z][A-Za-z0-9_-]*)\}$/.exec(taskExecution.default) : null;
        const interactionId = match?.[1];
        if (!interactionId) fail('tasks.execution.default 必须引用 {answers.<interactionId>}');
        const input = (node.interactions ?? []).find((item: PlainObject) => item.id === interactionId);
        if (!input || input.type !== 'select' || !Array.isArray(input.options)) fail('tasks.execution.default 必须引用 lifecycle.start 中的 select interaction');
        const optionValues = new Set(input.options.map((option: PlainObject) => option.value));
        if (taskExecution.allowed.some((value: string) => !optionValues.has(value))) fail('tasks.execution.allowed 必须在默认执行方式交互中提供');
      }
    }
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
          : src?.tasks && !src.tasks.target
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
        if (!ancestors.has(t.target) || nodes.get(t.target)?.type !== 'agent' || nodes.get(t.target)?.tasks)
          fail('retry 只支持上游非 task 阶段节点');
      } else if (t.action === 'rework' && t.target !== undefined) {
        const target = nodes.get(t.target);
        const targetTasks = target?.tasks as PlainObject | undefined;
        const isTaskExecution = targetTasks?.mode === 'execute' || (targetTasks?.mode === 'plan' && !targetTasks.target);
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
          (scope === 'result' && (node.type !== 'agent' || !entry.action)) ||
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
    if (node.resources || node.type === 'agent')
      node.resourceSelection = selectionFor(items, node.resources?.mode ?? 'all', node.userInputs);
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
