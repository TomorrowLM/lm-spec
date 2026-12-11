import test from 'node:test';
import assert from 'node:assert/strict';
import { selectDispatchAgent } from '../dist/nodes/agent.js';

test('task 派发执行者按显式值、任务值、DSH 宿主、旧 executor、流程默认、项目默认解析', () => {
  const defaults = { flow: 'flow-agent', project: 'project-agent' };
  const autoTask = { execution: { mode: 'subagent', agent: 'auto' } };
  assert.equal(selectDispatchAgent(autoTask, 'explicit-agent', 'vscode-agent', defaults), 'explicit-agent');
  assert.equal(selectDispatchAgent({ execution: { mode: 'subagent', agent: 'task-agent' } }, undefined, 'dsh', defaults), 'task-agent');
  assert.equal(selectDispatchAgent(autoTask, undefined, 'dsh', defaults), 'dsh');
  assert.equal(selectDispatchAgent({ executor: 'legacy-agent' }, undefined, 'unknown', defaults), 'legacy-agent');
  assert.equal(selectDispatchAgent(autoTask, undefined, 'vscode-agent', defaults), 'flow-agent');
  assert.equal(selectDispatchAgent(autoTask, undefined, 'unknown', { project: 'project-agent' }), 'project-agent');
  assert.equal(selectDispatchAgent(autoTask, undefined, 'unknown', {}), undefined);
});
