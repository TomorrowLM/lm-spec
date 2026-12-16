import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { buildNodePrompt } from '../dist/nodes/prompt.js';
import { loadFlow } from '../dist/project/config/flow.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

function promptContext(node) {
  return {
    root: 'C:/project', designId: 'demo-design', designRef: 'docs/design/demo-design',
    docsRoot: 'docs', designsDir: 'docs/design', featuresDir: 'docs/features', templatesDir: '.spec/templates',
    variables: {}, flowName: 'demo', flow: { nodes: [node], variables: {} },
    config: { variables: {}, output: { root: 'docs', design: { dir: 'design', evidence: 'evidence/{nodeId}.md' }, features: { dir: 'features' } } },
  };
}

test('resourceSelection 输入卡展示资源选项、原生提问与聊天回退，并要求选择前暂停', () => {
  const node = {
    id: 'design', name: '技术方案', type: 'agent', resourceSelection: true,
    prerequisites: {
      skills: ['writing-doc', 'api-contract'],
      mcp: [{ server: 'lm-swagger', tools: ['get_swagger_mcp'], required: false }],
      tools: ['search_docs'],
    },
    resourceInstructions: [{ resource: 'writing-doc', instructions: '按项目模板整理技术文档。' }],
    instructions: '完成技术方案。',
  };
  const prompt = buildNodePrompt(promptContext(node), { designId: 'demo-design', title: 'Demo 需求', nodes: [], tasks: [] }, node);
  assert.match(prompt, /## 用户输入（开始前必须完成）/);
  assert.match(prompt, /当前会话实际提供的原生提问工具/);
  assert.match(prompt, /在聊天窗用普通文字提出同样的问题并等待用户回复/);
  assert.match(prompt, /- all：使用全部声明资源/);
  assert.match(prompt, /skill:writing-doc：技能 writing-doc/);
  assert.match(prompt, /mcp:lm-swagger：MCP lm-swagger/);
  assert.match(prompt, /tool:search_docs：工具 search_docs/);
  assert.match(prompt, /- none：不使用声明资源/);
  assert.match(prompt, /用户回答前不要读取按选择才启用的技能、调用 MCP\/工具或开始节点任务/);
  assert.match(prompt, /按项目模板整理技术文档/);
});

test('resourceSelection 用分组字段配置资源顺序和条件输入，并注入节点卡', () => {
  const node = {
    id: 'bug-analysis', name: 'Bug 分析', type: 'agent',
    resourceSelection: {
      mode: 'choose',
      skills: [
        { name: 'mcp-exe', instructions: '按技能说明查询云效。' },
        { name: 'gitnexus', instructions: '查询代码影响范围。' },
      ],
      mcp: [
        { server: 'yunxiao', tools: ['get_work_item'], required: true, inputs: [
          { id: 'workItemIds', label: '云效工作项 ID', type: 'text', required: true },
        ] },
        { server: 'figma', tools: ['get_node'], inputs: [
          { id: 'figmaReference', label: 'Figma 设计稿地址或节点 ID', type: 'text', required: true },
        ] },
      ],
      tools: [],
      order: ['skill:mcp-exe', 'mcp:yunxiao', 'mcp:figma', 'skill:gitnexus'],
      inputs: [],
    },
    instructions: '逐条分析 Bug。',
  };
  const prompt = buildNodePrompt(promptContext(node), { designId: 'demo-design', title: 'Demo 需求', nodes: [], tasks: [] }, node);
  assert.match(prompt, /workItemIds.*云效工作项 ID/);
  assert.match(prompt, /figmaReference.*Figma 设计稿地址或节点 ID/);
  assert.match(prompt, /仅当选择 mcp:yunxiao 时必填/);
  assert.match(prompt, /仅当选择 mcp:figma 时必填/);
  assert.match(prompt, /resourceSelection 的执行顺序/);
  assert.ok(prompt.indexOf('mcp-exe') < prompt.indexOf('yunxiao'));
  assert.ok(prompt.indexOf('yunxiao') < prompt.indexOf('gitnexus'));
});

test('resourceSelection 缺省时保留全部声明资源的原有输入卡行为', () => {
  const node = { id: 'design', name: '技术方案', type: 'agent', prerequisites: { skills: ['writing-doc'], mcp: ['lm-swagger'] }, instructions: '完成技术方案。' };
  const prompt = buildNodePrompt(promptContext(node), { designId: 'demo-design', nodes: [], tasks: [] }, node);
  assert.match(prompt, /## 可用资源/);
  assert.match(prompt, /技能：writing-doc/);
  assert.match(prompt, /lm-swagger/);
  assert.match(prompt, /lm-swagger（工具由宿主提供）/);
  assert.doesNotMatch(prompt, /资源选择（先等用户选择）/);
});

test('流程节点 resourceSelection 接受分组配置并校验 mode 与 order', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-resource-selection-'));
  try {
    const flowDir = path.join(root, '.spec', 'flows');
    await mkdir(flowDir, { recursive: true });
    await writeFile(path.join(flowDir, 'demo.yaml'), 'name: demo\nnodes:\n  - id: design\n    type: agent\n    resourceSelection:\n      mode: choose\n      skills: [mcp-exe]\n      mcp:\n        - server: yunxiao\n          tools: [get_work_item]\n          inputs:\n            - { id: workItemId, label: 云效工作项 ID, type: text }\n      tools: []\n      order: [skill:mcp-exe, mcp:yunxiao]\n      inputs: []\n');
    const flow = await loadFlow(root, 'demo');
    assert.equal(flow.nodes[0].resourceSelection.mode, 'choose');
    assert.deepEqual(flow.nodes[0].prerequisites.skills, ['mcp-exe']);
    assert.equal(flow.nodes[0].prerequisites.mcp[0].server, 'yunxiao');
    assert.equal(flow.nodes[0].userInputs[0].id, 'workItemId');
    assert.equal(flow.nodes[0].userInputs[0].whenResourceSelected, 'mcp:yunxiao');

    await writeFile(path.join(flowDir, 'demo.yaml'), 'name: demo\nnodes:\n  - id: design\n    type: agent\n    resourceSelection:\n      mode: sometimes\n      skills: []\n      mcp: []\n      tools: []\n      order: []\n      inputs: []\n');
    await assert.rejects(() => loadFlow(root, 'demo'), /mode 只能是 choose、all 或 none/);

    await writeFile(path.join(flowDir, 'demo.yaml'), 'name: demo\nnodes:\n  - id: design\n    type: agent\n    resourceSelection:\n      mode: choose\n      steps: []\n');
    await assert.rejects(() => loadFlow(root, 'demo'), /不支持 resourceSelection.steps/);
  } finally { await cleanupWorkspace(root); }
});
