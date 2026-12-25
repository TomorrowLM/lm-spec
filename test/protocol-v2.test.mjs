import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compileProtocol } from '../dist/project/config/protocol.js';
import { activeNode, collectAnswers, requireResources } from '../dist/nodes/shared/conditions.js';
import { applyOperation, createLedger } from '../dist/controller/operations.js';
import { validateNodeAnswers } from '../dist/nodes/shared/inputs.js';
import { filterFlow, orderFlowNodeFields } from '../dist/project/config/flow-resources.js';

test('条件资源按序混排，按配置和上游回答启用，切换方式清除旧输入', () => {
  const flow = {
    version: 2,
    nodes: [
      { id: 'start', type: 'human', interactions: [{ id: 'scope', type: 'text', label: '范围' }] },
      {
        id: 'work',
        type: 'agent',
        presentation: 'compact',
        dependsOn: ['start'],
        interactions: [
          { id: 'mode', type: 'text', label: '方式' },
          { id: 'url', type: 'file', label: '文件', when: { 'answers.mode': 'auto' } },
          { id: 'count', type: 'number', label: '次数' },
        ],
        resources: {
          mode: 'all',
          items: [
            { type: 'tool', name: 'read' },
            {
              type: 'mcp',
              name: 'example',
              when: {
                'answers.mode': ['auto', 'mixed'],
                'nodes.start.answers.scope': 'web',
                'config.enabled': true,
                'output.root': 'docs',
              },
            },
            { type: 'skill', name: 'demo', required: true, when: { 'answers.mode': 'auto' } },
          ],
        },
      },
    ],
  };
  compileProtocol(flow, { output: { root: 'docs' }, enabled: true });
  const work = flow.nodes[1];
  const ledger = { nodes: [{ id: 'start', inputAnswers: { scope: 'web' } }], tasks: [] };
  const data = { mode: 'auto', count: 2, url: 'file.txt' };
  const active = activeNode(work, ledger, data);
  assert.deepEqual(active.resourceSelection.order, ['tool:read', 'mcp:example', 'skill:demo']);
  validateNodeAnswers(active, data);
  assert.throws(() => validateNodeAnswers(active, { ...data, count: '2' }), /数字/);
  const manual = collectAnswers({ ...work, inputAnswers: data }, ledger, { mode: 'manual' });
  assert.deepEqual(manual, { mode: 'manual', count: 2 });
  assert.deepEqual(activeNode(work, ledger, manual).resourceSelection.order, ['tool:read']);
  work.prerequisites = active.prerequisites;
  const filtered = filterFlow(flow, new Set(), new Set(['example']));
  assert.throws(() => requireResources(activeNode(filtered.nodes[1], ledger, data)), /skill:demo/);
  const cached = orderFlowNodeFields(filtered).nodes[1];
  assert.equal(cached.presentation, 'compact');
  assert.deepEqual(
    cached.resources.items.map((i) => i.name),
    ['read', 'example']
  );
  for (const key of [
    'userInputs',
    'inputs',
    'resourceSelection',
    'conditionValues',
    'missingResources',
    'prerequisites',
  ])
    assert.ok(!(key in cached));
});

test('拒绝无效的引用、模糊流转及过期提交，不能绕过人工验收', async () => {
  const invalid = (node) => () => compileProtocol({ version: 2, nodes: [{ id: 'a', type: 'agent', ...node }] });
  assert.throws(invalid({ references: ['missing'] }), /上游/);
  assert.throws(invalid({ type: 'action', action: 'run.shell' }), /action/);
  assert.throws(invalid({ transitions: [{ when: { 'result.status': 'partial' }, action: 'complete' }] }), /人工/);
  const rule = { when: { 'result.status': 'passed' }, action: 'complete' };
  const ledger = createLedger('demo', 'test', [
    { id: 'a', protocol: 2, type: 'agent', status: 'ready', transitions: [rule, rule] },
  ]);
  const op = { type: 'completeNode', nodeId: 'a', result: { status: 'passed' }, outputs: [] };
  await assert.rejects(applyOperation(ledger, op, '.'), /唯一|一条/);
  await assert.rejects(applyOperation(ledger, { ...op, submission: { revision: 42 } }, '.'), /已更新/);
  assert.equal(ledger.nodes[0].status, 'ready');
});

test('presentation 只接受 auto、compact、full 三种节点展示方式', () => {
  for (const presentation of ['auto', 'compact', 'full']) {
    assert.doesNotThrow(() => compileProtocol({
      version: 2,
      nodes: [{ id: 'a', type: 'agent', presentation }],
    }));
  }
  assert.throws(() => compileProtocol({
    version: 2,
    nodes: [{ id: 'a', type: 'agent', presentation: 'hidden' }],
  }), /presentation/);
});

test('routing action 声明任务登记、派发策略和用户意图', () => {
  const flow = {
    version: 2,
    nodes: [
      {
        id: 'split', type: 'agent', dependsOn: [],
        lifecycle: {
          routing: [{
            id: 'implementation-task-registration',
            trigger: '任务拆分确认后，将任务登记到实现节点。',
            then: { action: 'task.register', input: { targetNode: 'implement' } },
          }],
        },
      },
      {
        id: 'implement', type: 'agent', dependsOn: ['split'],
        lifecycle: {
          start: { interactions: [{
            id: 'defaultExecution', type: 'select', label: '默认执行方式', required: true,
            options: [{ value: 'inline', label: '主 Agent' }, { value: 'subagent', label: '子代理' }],
          }] },
          completion: { mode: 'all-tasks-reviewed' },
          userIntents: [{
            id: 'task-change', trigger: '用户提出返工或新增任务。',
            interactions: [{ id: 'changeKind', type: 'select', label: '改动类型', required: true,
              options: [{ value: 'rework', label: '返工' }, { value: 'addition', label: '新增' }] },
              { id: 'taskIds', type: 'multiSelect', label: '任务', source: 'ledger.tasks', required: true, when: { 'answers.changeKind': 'rework' } },
              { id: 'taskBrief', type: 'textarea', label: '新增任务要求', when: { 'answers.changeKind': 'addition' } }],
          }],
          routing: [
            { on: { event: 'task-ready', id: 'implementation-task-registration' }, then: { action: 'task.dispatch', input: {
              selection: 'per-task', default: 'answers.defaultExecution', allowed: ['inline', 'subagent'],
            } } },
            { on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.changeKind': 'rework' },
              then: { action: 'task.rework', input: { taskIds: 'answers.taskIds' } } },
            { on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.changeKind': 'addition' },
              then: { action: 'task.create', input: { brief: 'answers.taskBrief' } } },
          ],
        },
      },
      {
        id: 'verification', type: 'agent', dependsOn: ['implement'],
        lifecycle: { routing: [{ when: { 'result.status': 'passed' }, then: { action: 'node.complete' } }] },
      },
    ],
  };

  compileProtocol(flow);
  assert.equal(flow.nodes[0].taskSplit, true);
  assert.equal(flow.nodes[0].taskRegistrationRouteId, 'implementation-task-registration');
  assert.equal(flow.nodes[0].taskTarget, 'implement');
  assert.equal(flow.nodes[1].taskExecution, true);
  assert.deepEqual(flow.nodes[1].taskExecutionPolicy, {
    selection: 'per-task', default: 'answers.defaultExecution', allowed: ['inline', 'subagent'],
  });
  assert.equal(flow.nodes[1].lifecycle.userIntents[0].id, 'task-change');
  assert.deepEqual(flow.nodes[2].transitions, [{ when: { 'result.status': 'passed' }, action: 'complete' }]);
});

test('事件路由必须引用唯一且匹配的任务来源 ID', () => {
  const makeFlow = (registrationId, taskReadyId) => ({
    version: 2,
    nodes: [
      {
        id: 'split', type: 'agent',
        lifecycle: { routing: [{
          id: registrationId,
          trigger: '任务拆分方案确认后登记到实现节点。',
          then: { action: 'task.register', input: { targetNode: 'implement' } },
        }] },
      },
      {
        id: 'implement', type: 'agent', dependsOn: ['split'],
        lifecycle: { routing: [{
          on: { event: 'task-ready', id: taskReadyId },
          then: { action: 'task.dispatch' },
        }] },
      },
    ],
  });

  const flow = makeFlow('implementation-tasks', 'implementation-tasks');
  assert.doesNotThrow(() => compileProtocol(flow));
  assert.equal(flow.nodes[1].taskSourceRouteId, 'implementation-tasks');
  assert.throws(() => compileProtocol(makeFlow(undefined, 'implementation-tasks')), /task\.register.*id/);
  assert.throws(() => compileProtocol(makeFlow('implementation-tasks', undefined)), /task-ready.*id/);
  assert.throws(() => compileProtocol(makeFlow('different-source', 'implementation-tasks')), /来源.*implementation-tasks/);
});

test('lifecycle.userIntents 使用文字触发、结构化交互和固定 task routing 动作', () => {
  const node = {
    id: 'implementation',
    type: 'agent',
    lifecycle: {
      userIntents: [{
        id: 'task-change',
        trigger: '用户在编码节点执行期间提出新要求、返工要求或范围调整时触发。',
        interactions: [
          { id: 'changeKind', type: 'select', label: '处理方式', required: true, options: [{ value: 'rework', label: '返工' }, { value: 'addition', label: '新增' }] },
          { id: 'taskIds', type: 'multiSelect', label: '任务', source: 'ledger.tasks', required: true, when: { 'answers.changeKind': 'rework' } },
          { id: 'taskBrief', type: 'textarea', label: '补充', required: false, when: { 'answers.changeKind': 'addition' } },
        ],
      }],
      routing: [
        { id: 'implementation-task-registration', trigger: '用户确认任务方案后登记任务。', then: { action: 'task.register' } },
        { on: { event: 'task-ready', id: 'implementation-task-registration' }, then: { action: 'task.dispatch' } },
        { on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.changeKind': 'rework' }, then: { action: 'task.rework', input: { taskIds: 'answers.taskIds' } } },
        { on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.changeKind': 'addition' }, then: { action: 'task.create', input: { brief: 'answers.taskBrief' } } },
      ],
    },
  };

  assert.doesNotThrow(() => compileProtocol({ version: 2, nodes: [node] }));
  assert.equal(node.lifecycle.userIntents[0].trigger, '用户在编码节点执行期间提出新要求、返工要求或范围调整时触发。');
  assert.deepEqual(node.transitions, []);
  assert.equal(node.lifecycle.routing.find(route => route.on?.event === 'task-ready')?.then.action, 'task.dispatch');
  const routedNode = {
    id: 'verification', type: 'agent',
    lifecycle: { routing: [{ when: { 'result.status': 'passed' }, then: { action: 'node.complete' } }] },
  };
  assert.doesNotThrow(() => compileProtocol({ version: 2, nodes: [routedNode] }));
  assert.deepEqual(routedNode.transitions, [{ when: { 'result.status': 'passed' }, action: 'complete' }]);
  assert.throws(() => compileProtocol({ version: 2, nodes: [{
    ...node,
    lifecycle: { ...node.lifecycle, userIntents: [{ id: 'task-change', trigger: '   ' }] },
  }] }), /trigger.*非空/);
  assert.throws(() => compileProtocol({ version: 2, nodes: [{
    ...node,
    lifecycle: { ...node.lifecycle, userIntents: [{ id: 'task-change', trigger: '用户提出新要求时触发。', interactions: [{ id: 'kind', type: 'select', label: '类型', options: [{ value: 'rework', label: '返工' }] }] }], routing: [{ on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.kind': 'rework' }, then: { action: 'task.rework', input: { taskIds: 'answers.taskIds' } } }] },
  }] }), /task\.rework.*ledger\.tasks/);
  assert.throws(() => compileProtocol({ version: 2, nodes: [{
    id: 'implementation', type: 'agent', lifecycle: { userIntents: [{ id: 'task-change', trigger: '用户提出新要求时触发。', interactions: [{ id: 'changeKind', type: 'select', label: '类型', options: [{ value: 'addition', label: '新增' }] }] }], routing: [{ on: { event: 'user-intent', id: 'unknown' }, when: { 'answers.changeKind': 'addition' }, then: { action: 'task.create' } }] },
  }] }), /user-intent 事件必须引用/);
  assert.throws(() => compileProtocol({ version: 2, nodes: [{
    id: 'implementation', type: 'agent', lifecycle: { userIntents: [{ id: 'task-change', trigger: '用户提出新要求时触发。', interactions: [{ id: 'changeKind', type: 'select', label: '类型', options: [{ value: 'addition', label: '新增' }] }] }], routing: [{ on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.changeKind': 'addition' }, then: { action: 'task.dispatch' } }] },
  }] }), /user-intent 事件只能路由到/);
  assert.throws(() => compileProtocol({ version: 2, nodes: [{
    id: 'implementation', type: 'agent', lifecycle: {
      userIntents: [{ id: 'task-change', trigger: '用户提出新要求时触发。', interactions: [
        { id: 'changeKind', type: 'select', label: '类型', options: [{ value: 'rework', label: '返工' }, { value: 'addition', label: '新增' }] },
        { id: 'taskIds', type: 'multiSelect', label: '任务', source: 'ledger.tasks', when: { 'answers.changeKind': 'rework' } },
      ] }],
      routing: [{ on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.changeKind': 'rework' }, then: { action: 'task.rework', input: { taskIds: 'answers.taskIds' } } }],
    },
  }] }), /必须覆盖.*全部选择值/);
  assert.throws(() => compileProtocol({ version: 2, nodes: [{
    id: 'implementation', type: 'agent', lifecycle: {
      userIntents: [
        { id: 'one', trigger: '用户提出新增要求时触发。', interactions: [{ id: 'kind', type: 'select', label: '类型', options: [{ value: 'addition', label: '新增' }] }] },
        { id: 'two', trigger: '用户提出另一项新增要求时触发。', interactions: [{ id: 'kind', type: 'select', label: '类型', options: [{ value: 'addition', label: '新增' }] }] },
      ],
      routing: [{ on: { event: 'user-intent', id: 'one' }, when: { 'answers.kind': 'addition' }, then: { action: 'task.create' } }],
    },
  }] }), /用户意图 two 必须由.*处理/);
  assert.throws(() => compileProtocol({ version: 2, nodes: [{
    id: 'implementation', type: 'agent', lifecycle: {
      userIntents: [{ id: 'task-change', trigger: '用户提出新要求时触发。', interactions: [
        { id: 'kind', type: 'select', label: '类型', options: [{ value: 'addition', label: '新增' }] },
        { id: 'execution', type: 'select', label: '执行方式', options: [{ value: 'window', label: '窗口' }], when: { 'answers.kind': 'addition' } },
      ] }],
      routing: [{ on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.kind': 'addition' }, then: { action: 'task.create', input: { execution: 'answers.execution' } } }],
    },
  }] }), /execution 只支持 inline 和 subagent/);
});

test('多人并行修改后，返工不能遗留已审查的下游依赖任务', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-rework-dependents-'));
  try {
    await writeFile(path.join(root, 'a.md'), '# A\n');
    await writeFile(path.join(root, 'b.md'), '# B\n');
  const ledger = createLedger('demo', 'test', [
    { id: 'code', type: 'agent', status: 'reviewed', taskExecution: true },
    {
      id: 'review',
      type: 'agent',
      protocol: 2,
      status: 'ready',
      dependsOn: ['code'],
      transitions: [{ when: { 'result.status': 'failed' }, action: 'rework' }],
    },
  ]);
  ledger.tasks = ['a', 'b'].map((id) => ({
    id,
    nodeId: 'code',
    status: 'reviewed',
    reworks: [],
    task: `${id}.md`,
    dependsOn: id === 'b' ? ['a'] : [],
  }));
  await assert.rejects(
    applyOperation(
      ledger,
      {
        type: 'completeNode',
        nodeId: 'review',
        outputs: [],
        result: { status: 'failed', tasks: ['a'], reason: '接口变动' },
        submission: { revision: 0, files: { a: 'a.md' } },
      },
      root
    ),
    /依赖任务.*b/
  );
  assert.equal(ledger.tasks[0].status, 'reviewed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
