import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildNodePrompt } from '../dist/prompts/node-input.js';
import { renderTaskIntentPrompt } from '../dist/prompts/task-requests.js';
import { buildNewSessionReworkPrompt, buildSubagentTaskHandoffPrompt, buildTaskDispatchPrompt } from '../dist/prompts/task-execution.js';
import { loadFlow } from '../dist/project/config/flow.js';
import { orderFlowNodeFields } from '../dist/project/config/flow-resources.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

function promptContext(node) {
  return {
    root: 'C:/project', designId: 'demo-design', designRef: 'docs/design/demo-design',
    docsRoot: 'docs', designsDir: 'docs/design', featuresDir: 'docs/features', templatesDir: '.spec/templates',
    variables: {}, flowName: 'demo', flow: { nodes: [node], variables: {} },
    config: { variables: {}, output: { root: 'docs', design: { dir: 'design', evidence: 'evidence/{nodeId}.md' }, features: { dir: 'features' } } },
  };
}

test('Copilot 交接提示只携带动态任务信息，CLI 操作由 lm-spec 技能说明', () => {
  const prompt = buildTaskDispatchPrompt({
    taskId: 'task-0001', briefAbsolute: 'C:/project/tasks/task-0001.md', root: 'C:/project',
    designId: 'demo-design', runId: 'run-123', checkpointPolling: true,
  });
  assert.match(prompt, /task-0001/);
  assert.match(prompt, /run-123/);
  assert.match(prompt, /lm-spec SKILL\.md/);
  assert.match(prompt, /任务简报/);
  assert.doesNotMatch(prompt, /lm-spec --cwd/);
  assert.doesNotMatch(prompt, /task checkpoint/);
  assert.doesNotMatch(prompt, /task submit/);
  const handoff = buildSubagentTaskHandoffPrompt({
    taskId: 'task-0001', root: 'C:/project', designId: 'demo-design', runId: 'run-123', checkpointPolling: true,
  });
  assert.match(handoff, /task-0001/);
  assert.match(handoff, /run-123/);
  assert.match(handoff, /lm-spec SKILL\.md/);
  assert.doesNotMatch(handoff, /lm-spec --cwd/);
  assert.doesNotMatch(handoff, /task checkpoint/);
  const newSession = buildNewSessionReworkPrompt({
    taskId: 'task-0001', reworkId: 'rework-1', runId: 'run-456', root: 'C:/project', designId: 'demo-design',
    taskFile: 'C:/project/tasks/task-0001.md', resultFile: 'C:/project/results/task-0001.md', checkpointPolling: true,
  });
  assert.match(newSession, /task-0001/);
  assert.match(newSession, /rework-1/);
  assert.match(newSession, /run-456/);
  assert.match(newSession, /task-0001\.md/);
  assert.match(newSession, /result.*task-0001\.md/);
  assert.match(newSession, /lm-spec SKILL\.md/);
  assert.doesNotMatch(newSession, /lm-spec --cwd/);
  assert.doesNotMatch(newSession, /task checkpoint/);
  assert.doesNotMatch(newSession, /task submit/);
});

test('v2 resources 输入卡展示资源选项、原生提问与聊天回退，并要求选择前暂停', () => {
  const node = {
    id: 'design', name: '技术方案', type: 'agent', resources: {
      mode: 'choose', items: [
        { type: 'skill', name: 'writing-doc', instructions: '按项目模板整理技术文档。' },
        { type: 'skill', name: 'api-contract' },
        { type: 'mcp', name: 'lm-swagger', tools: ['get_swagger_mcp'], required: false },
        { type: 'tool', name: 'search_docs' },
      ],
    },
    instructions: '完成技术方案。',
  };
  const context = promptContext(node);
  const ledger = { designId: 'demo-design', title: 'Demo 需求', nodes: [], tasks: [] };
  const fallback = buildNodePrompt(context, ledger, node);
  assert.match(fallback, /## 用户输入（开始前需要收集）/);
  assert.match(fallback, /当前适配器没有接通原生提问 API/);
  assert.match(fallback, /统一交互请求/);
  assert.match(fallback, /"value":"all","label":"全部资源"/);
  assert.match(fallback, /"value":"skill:writing-doc","label":"技能 writing-doc"/);
  assert.match(fallback, /"value":"mcp:lm-swagger","label":"MCP lm-swagger"/);
  assert.match(fallback, /"value":"tool:search_docs","label":"工具 search_docs"/);
  assert.match(fallback, /"value":"none","label":"不使用资源"/);
  assert.match(fallback, /用户完成本轮资源选择前，不读取对应技能或调用相应 MCP\/工具/);
  assert.match(fallback, /按项目模板整理技术文档/);

  const native = buildNodePrompt(context, ledger, node, {
    tool: 'ask_user_question', limits: ['root-session-only'],
    prepare: request => ({ tool: 'ask_user_question', arguments: { questions: request.questions }, answerFormat: 'answers by id' }),
  });
  assert.match(native, /当前适配器可准备 ask_user_question/);
  assert.match(native, /原生调用参数/);
  assert.match(native, /"value":"mcp:lm-swagger","label":"MCP lm-swagger"/);
});

test('节点执行卡中的嵌套 JSON 使用紧凑序列化', () => {
  const node = {
    id: 'design', name: '技术方案', type: 'agent',
    sources: [{ kind: 'api', required: true, record: ['tool', 'source'] }],
    instructions: '完成技术方案。',
  };
  const prompt = buildNodePrompt(promptContext(node), { designId: 'demo-design', title: 'Demo 需求', nodes: [], tasks: [] }, node);
  assert.match(prompt, /\{"kind":"api","required":true,"record":\["tool","source"\]\}/);
  assert.doesNotMatch(prompt, /\n  "kind": "api"/);
});

test('v2 resources 先收资源选择，再显示该选择激活的条件问题', () => {
  const node = {
    id: 'bug-analysis', name: 'Bug 分析', type: 'agent',
    resources: {
      mode: 'choose',
      items: [
        { type: 'skill', name: 'mcp-exe', instructions: '按技能说明查询云效。' },
        { type: 'mcp', name: 'yunxiao', tools: ['get_work_item'], required: true, inputs: [
          { id: 'workItemIds', label: '云效工作项 ID', type: 'text', required: true },
        ] },
        { type: 'mcp', name: 'figma', tools: ['get_node'], inputs: [
          { id: 'figmaReference', label: 'Figma 设计稿地址或节点 ID', type: 'text', required: true },
        ] },
        { type: 'skill', name: 'gitnexus', instructions: '查询代码影响范围。' },
      ],
    },
    userInputs: [
      { id: 'workItemIds', label: '云效工作项 ID', type: 'text', required: true, whenResourceSelected: 'mcp:yunxiao' },
      { id: 'figmaReference', label: 'Figma 设计稿地址或节点 ID', type: 'text', required: true, whenResourceSelected: 'mcp:figma' },
    ],
    instructions: '逐条分析 Bug。',
  };
  const prompt = buildNodePrompt(promptContext(node), { designId: 'demo-design', title: 'Demo 需求', nodes: [], tasks: [] }, node);
  assert.doesNotMatch(prompt, /workItemIds|figmaReference/);
  assert.match(prompt, /"value":"mcp:yunxiao","label":"MCP yunxiao"/);
  assert.match(prompt, /"value":"mcp:figma","label":"MCP figma"/);

  const selectedPrompt = buildNodePrompt(promptContext(node), {
    designId: 'demo-design', title: 'Demo 需求',
    nodes: [{ id: 'bug-analysis', inputAnswers: { resources: ['mcp:yunxiao'] } }], tasks: [],
  }, node);
  assert.match(selectedPrompt, /workItemIds.*云效工作项 ID/);
  assert.doesNotMatch(selectedPrompt, /figmaReference/);
  assert.doesNotMatch(prompt, /仅当选择 mcp:yunxiao 时必填/);
  assert.doesNotMatch(selectedPrompt, /仅当选择 mcp:figma 时必填/);
  assert.match(selectedPrompt, /仅当选择 mcp:yunxiao 时必填/);
  assert.ok(prompt.indexOf('mcp-exe') < prompt.indexOf('yunxiao'));
  assert.ok(prompt.indexOf('yunxiao') < prompt.indexOf('gitnexus'));
});

test('任务请求按 trigger 触发交互，并按声明的 task routing 动作处理', () => {
  const node = {
    id: 'implementation', name: '编码实现', type: 'agent',
    lifecycle: {
      userIntents: [{
        id: 'task-change', trigger: '用户在编码节点执行期间提出新要求或返工要求时触发。',
        interactions: [
          { id: 'changeKind', type: 'select', label: '处理方式', required: true, options: [{ value: 'rework', label: '返工已有任务' }, { value: 'addition', label: '新增功能或任务' }] },
          { id: 'taskIds', type: 'multiSelect', label: '选择需要返工的任务', source: 'ledger.tasks', required: true, when: { 'answers.changeKind': 'rework' } },
          { id: 'taskBrief', type: 'textarea', label: '补充任务', required: false, when: { 'answers.changeKind': 'addition' } },
          { id: 'execution', type: 'select', label: '执行方式', required: false, options: [{ value: 'inline', label: '主 Agent' }, { value: 'subagent', label: '子代理' }], when: { 'answers.changeKind': 'addition' } },
        ],
      }],
      routing: [
        { id: 'implementation-task-registration', trigger: '用户确认任务方案后登记任务。', then: { action: 'task.register' } },
        { on: { event: 'task-ready', id: 'implementation-task-registration' }, then: { action: 'task.dispatch' } },
        { on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.changeKind': 'rework' }, then: { action: 'task.rework', input: { taskIds: 'answers.taskIds' } } },
        { on: { event: 'user-intent', id: 'task-change' }, when: { 'answers.changeKind': 'addition' }, then: { action: 'task.create', input: { brief: 'answers.taskBrief', execution: 'answers.execution' } } },
      ],
    },
    instructions: '按 lifecycle.userIntents 和 lifecycle.routing 处理任务变更。',
  };
  const ledger = {
    designId: 'demo-design', title: 'Demo 需求', nodes: [], tasks: [
      { id: 'task-0001', nodeId: 'implementation', title: '登录表单', status: 'reviewed' },
      { id: 'task-0002', nodeId: 'implementation', title: '尚未启动', status: 'pending' },
      { id: 'task-0003', nodeId: 'other-node', title: '其他节点任务', status: 'reviewed' },
    ],
  };
  const prompt = buildNodePrompt(promptContext(node), ledger, node, {
    tool: 'ask_user_question', limits: ['unsupported-types-fallback'],
    prepare: request => ({ tool: 'ask_user_question', arguments: { questions: request.questions }, answerFormat: 'answers by id' }),
  });

  assert.match(prompt, /## 任务事件与用户意图/);
  assert.match(prompt, /用户在编码节点执行期间提出新要求或返工要求时触发/);
  assert.match(prompt, /节点开始时不主动提出意图交互/);
  assert.match(prompt, /ask_user_question/);
  assert.match(prompt, /选择需要返工的任务/);
  assert.match(prompt, /task-ready.*task\.dispatch/);
  assert.match(prompt, /implementation-task-registration/);
  assert.match(prompt, /task\.rework/);
  assert.match(prompt, /task\.create/);
  assert.match(prompt, /task request add --kind user-rework/);
  assert.match(prompt, /task add implementation --request/);
  assert.doesNotMatch(prompt, /node input implementation.*changeKind/);

  const noTasksPrompt = buildNodePrompt(promptContext(node), {
    designId: 'demo-design', title: 'Demo 需求', nodes: [], tasks: [],
  }, node);
  assert.match(noTasksPrompt, /用户在编码节点执行期间提出新要求或返工要求时触发/);
  assert.match(noTasksPrompt, /隐藏返工选项/);
  assert.doesNotMatch(noTasksPrompt, /选择需要返工的任务/);

  const childRequest = renderTaskIntentPrompt({
    node, designId: 'demo-design', tasks: ledger.tasks,
    sourceTaskId: 'task-0001', runId: 'run-123',
  }).join('\n');
  assert.match(childRequest, /--source-task task-0001 --run-id run-123/);
  const handoff = buildSubagentTaskHandoffPrompt({
    taskId: 'task-0001', root: 'C:/project', designId: 'demo-design', runId: 'run-123', taskRequestPrompt: childRequest,
  });
  assert.match(handoff, /## 任务事件与用户意图/);
  assert.match(handoff, /--source-task task-0001 --run-id run-123/);
});

test('v2 resources mode all 保留全部声明资源的输入卡行为', () => {
  const node = { id: 'design', name: '技术方案', type: 'agent', resources: { mode: 'all', items: [{ type: 'skill', name: 'writing-doc' }, { type: 'mcp', name: 'lm-swagger' }] }, instructions: '完成技术方案。' };
  const prompt = buildNodePrompt(promptContext(node), { designId: 'demo-design', nodes: [], tasks: [] }, node);
  assert.match(prompt, /## 可用资源/);
  assert.match(prompt, /skill:writing-doc：技能 writing-doc/);
  assert.match(prompt, /lm-swagger/);
  assert.match(prompt, /MCP lm-swagger（可选）/);
  assert.doesNotMatch(prompt, /资源选择（先等用户选择）/);
});

test('presentation 控制聊天展示方式，但不隐藏 human 必需交互', () => {
  const node = {
    id: 'approval', name: '需求确认', type: 'human', presentation: 'compact',
    interactions: [{ id: 'confirmed', type: 'confirm', label: '需求范围是否确认？', required: true }],
  };
  node.userInputs = node.interactions;
  const prompt = buildNodePrompt(promptContext(node), {
    designId: 'demo-design', nodes: [], tasks: [],
  }, node);

  assert.match(prompt, /## 对话展示方式/);
  assert.match(prompt, /简洁展示/);
  assert.match(prompt, /仍必须展示当前生效的问题和选项/);
  assert.match(prompt, /需求范围是否确认/);

  const automatic = buildNodePrompt(promptContext({ ...node, presentation: 'auto' }), {
    designId: 'demo-design', nodes: [], tasks: [],
  }, { ...node, presentation: 'auto' });
  assert.doesNotMatch(automatic, /## 对话展示方式/);

  const full = buildNodePrompt(promptContext({ ...node, presentation: 'full' }), {
    designId: 'demo-design', nodes: [], tasks: [],
  }, { ...node, presentation: 'full' });
  assert.match(full, /完整执行卡展示到聊天窗/);
});

test('流程节点 presentation 与 resources 经 loader 校验并保留', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-resource-selection-'));
  try {
    const flowDir = path.join(root, '.spec', 'flows');
    await mkdir(flowDir, { recursive: true });
    await writeFile(path.join(flowDir, 'demo.yaml'), 'version: 2\nname: demo\nnodes:\n  - id: design\n    type: agent\n    presentation: compact\n    resources:\n      mode: choose\n      items:\n        - { type: skill, name: mcp-exe }\n        - type: mcp\n          name: yunxiao\n          tools: [get_work_item]\n          inputs:\n            - { id: workItemId, label: 云效工作项 ID, type: text }\n');
    const flow = await loadFlow(root, 'demo');
    assert.equal(flow.nodes[0].presentation, 'compact');
    assert.equal(flow.nodes[0].resourceSelection.mode, 'choose');
    assert.deepEqual(flow.nodes[0].prerequisites.skills, ['mcp-exe']);
    assert.equal(flow.nodes[0].prerequisites.mcp[0].server, 'yunxiao');
    assert.equal(flow.nodes[0].userInputs[0].id, 'workItemId');
    assert.equal(flow.nodes[0].userInputs[0].whenResourceSelected, 'mcp:yunxiao');

    await writeFile(path.join(flowDir, 'demo.yaml'), 'version: 2\nname: demo\nnodes:\n  - id: design\n    type: agent\n    resources: { mode: sometimes, items: [] }\n');
    await assert.rejects(() => loadFlow(root, 'demo'), /resources 格式无效/);

    await writeFile(path.join(flowDir, 'demo.yaml'), 'version: 2\nname: demo\nnodes:\n  - id: design\n    type: agent\n    resourceSelection: { mode: choose }\n');
    await assert.rejects(() => loadFlow(root, 'demo'), /不支持旧字段 resourceSelection/);

    await writeFile(path.join(flowDir, 'demo.yaml'), 'version: 2\nname: demo\nnodes:\n  - id: design\n    type: agent\n    presentation: hidden\n');
    await assert.rejects(() => loadFlow(root, 'demo'), /presentation/);
  } finally { await cleanupWorkspace(root); }
});

test('文字型用户意图和统一节点 routing 在缓存字段排序时保留', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-routing-order-'));
  try {
    const flowDir = path.join(root, '.spec', 'flows');
    await mkdir(flowDir, { recursive: true });
    await writeFile(path.join(flowDir, 'demo.yaml'), `version: 2\nname: demo\nnodes:\n  - id: implementation\n    type: agent\n    lifecycle:\n      userIntents:\n        - id: task-change\n          trigger: 用户提出新要求时触发。\n          interactions:\n            - id: kind\n              type: select\n              label: 处理方式\n              options: [{ value: addition, label: 新增 }]\n      routing:\n        - id: implementation-task-registration\n          trigger: 用户确认任务方案后登记任务。\n          then: { action: task.register }\n        - on: { event: task-ready, id: implementation-task-registration }\n          then: { action: task.dispatch }\n        - on: { event: user-intent, id: task-change }\n          when: { answers.kind: addition }\n          then: { action: task.create }\n  - id: verification\n    type: agent\n    dependsOn: [implementation]\n    lifecycle:\n      routing:\n        - when: { 'result.status': passed }\n          then: { action: node.complete }\n`);
    const flow = await loadFlow(root, 'demo');
    const ordered = orderFlowNodeFields(flow);
    const routes = ordered.nodes[1].lifecycle.routing;
    assert.deepEqual(routes, [{ when: { 'result.status': 'passed' }, then: { action: 'node.complete' } }]);
    assert.equal(ordered.nodes[0].lifecycle.userIntents[0].trigger, '用户提出新要求时触发。');
  } finally {
    await cleanupWorkspace(root);
  }
});
