import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const codingNodes = [
  ['standard.yaml', 'implementation'],
  ['front-end.yaml', 'p4-implement'],
  ['bugfix.yaml', 'fix-implementation'],
];

test('编码流程先让用户选择已有 task 返工或新增工作', async () => {
  for (const [flowFile, nodeId] of codingNodes) {
    const source = await readFile(new URL(`../assets/flows/${flowFile}`, import.meta.url), 'utf8');
    const flow = parse(source);
    const node = flow.nodes.find(item => item.id === nodeId);
    assert.ok(node, `${flowFile} 缺少编码节点 ${nodeId}`);
    assert.match(node.instructions, /先让用户选择“返工现有子任务”或“新增功能\/扩大范围”/);
    assert.match(node.instructions, /宿主适配器原生交互 API/);
    assert.match(node.instructions, /不得按措辞自行分类/);
    assert.match(node.instructions, /用户未指定目标 task 时，再通过同一交互 API 让用户从当前 tasks\.json 的任务中选择/);
  }
});
