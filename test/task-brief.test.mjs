import test from 'node:test';
import assert from 'node:assert/strict';
import { taskBrief } from '../dist/prompts/task-brief.js';

test('任务简报压缩用户输入 JSON，并只列一次结果文件', async () => {
  const context = {
    root: 'C:/project', docsRoot: 'docs', designsDir: 'docs/design', guideDir: 'docs/guide',
    templatesDir: '.spec/templates', designId: 'demo-design', designRef: 'docs/design/demo-design',
    flowName: 'standard', variables: {},
    config: { output: { root: 'docs', guide: { dir: 'guide' }, design: { dir: 'design', evidence: 'evidence/{nodeId}.md' } } },
    flow: { nodes: [], variables: {} },
  };
  const node = {
    id: 'implementation', name: '编码实现', instructions: '实现已确认任务。',
    outputs: [{ file: 'docs/results/task-0001.md' }], prerequisites: {}, inputs: [],
  };
  const task = { id: 'task-0001', title: '实现页面', resultFile: 'docs/results/task-0001.md' };
  const brief = await taskBrief(context, node, task, undefined, 'run-1', { discovery: { confirmed: true, note: '按已确认范围' } });

  assert.equal(brief.match(/docs\/results\/task-0001\.md/g)?.length, 1);
  assert.match(brief, /\{"discovery":\{"confirmed":true,"note":"按已确认范围"\}\}/);
});
