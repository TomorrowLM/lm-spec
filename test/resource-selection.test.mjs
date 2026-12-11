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

test('resourceSelection 输入卡在聊天窗提供全部、逐项和不选，并要求选择前暂停', () => {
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
  assert.match(prompt, /资源选择（先等用户选择）/);
  assert.match(prompt, /\[ \] 全部/);
  assert.match(prompt, /技能：writing-doc/);
  assert.match(prompt, /MCP：lm-swagger/);
  assert.match(prompt, /工具：search_docs/);
  assert.match(prompt, /\[ \] 都不选/);
  assert.match(prompt, /用户回复前，不得读取技能文件、调用 MCP\/工具或开始节点任务/);
  assert.match(prompt, /按项目模板整理技术文档/);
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

test('流程节点 resourceSelection 只接受布尔值', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-resource-selection-'));
  try {
    const flowDir = path.join(root, '.spec', 'flows');
    await mkdir(flowDir, { recursive: true });
    await writeFile(path.join(flowDir, 'demo.yaml'), 'name: demo\nnodes:\n  - id: design\n    type: agent\n    resourceSelection: true\n');
    const flow = await loadFlow(root, 'demo');
    assert.equal(flow.nodes[0].resourceSelection, true);

    await writeFile(path.join(flowDir, 'demo.yaml'), 'name: demo\nnodes:\n  - id: design\n    type: agent\n    resourceSelection: enabled\n');
    await assert.rejects(() => loadFlow(root, 'demo'), /resourceSelection 必须是布尔值/);
  } finally { await cleanupWorkspace(root); }
});
