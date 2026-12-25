import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { parse } from 'yaml';

const codingNodes = [
  ['standard.yaml', 'implementation'],
  ['front-end.yaml', 'p4-implement'],
  ['bugfix.yaml', 'fix-implementation'],
];

test('三个编码流程用文字 trigger、条件交互和固定路由动作处理任务变更', async () => {
  for (const [flowFile, nodeId] of codingNodes) {
    const source = await readFile(new URL(`../assets/flows/${flowFile}`, import.meta.url), 'utf8');
    const flow = parse(source);
    const node = flow.nodes.find(item => item.id === nodeId);
    assert.ok(node, `${flowFile} 缺少编码节点 ${nodeId}`);
    const intent = node.lifecycle?.userIntents?.find(item => item.id === 'task-change');
    assert.ok(intent, `${flowFile} 缺少 lifecycle.userIntents.task-change`);
    assert.match(intent.trigger, /用户.*提出.*修改要求/);
    assert.match(intent.trigger, /[\u4e00-\u9fff]/);
    assert.deepEqual(intent.interactions.map(item => item.id), ['changeKind', 'taskIds', 'taskBrief', 'execution']);
    assert.deepEqual(intent.interactions[0].options.map(item => item.value), ['rework', 'addition']);
    assert.equal(intent.interactions[1].source, 'ledger.tasks');
    const routes = node.lifecycle.routing;
    assert.ok(routes.some(item => item.on?.event === 'task-ready' && item.then?.action === 'task.dispatch'));
    assert.ok(routes.some(item => item.on?.event === 'user-intent' && item.when?.['answers.changeKind'] === 'rework' && item.then?.action === 'task.rework'));
    assert.ok(routes.some(item => item.on?.event === 'user-intent' && item.when?.['answers.changeKind'] === 'addition' && item.then?.action === 'task.create'));
    assert.doesNotMatch(node.instructions, /lifecycle\.routing|lm-spec task|tasks\.json|task request/);
    assert.doesNotMatch(node.instructions, /request add --kind/);
  }
});
