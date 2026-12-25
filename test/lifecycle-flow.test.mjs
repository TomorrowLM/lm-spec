import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { submitWithRunId, rememberRunId } from './helpers/run-id.mjs';

const packageRoot = path.resolve('.');
const bin = path.resolve('bin/lm-spec.js');
function cli(root, ...args) {
  args = submitWithRunId(root, args);
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills') },
  });
  let json;
  try { json = JSON.parse(result.stdout); } catch { /* text output */ }
  rememberRunId(root, args, json);
  return { status: result.status, text: `${result.stdout}${result.stderr}`, json };
}

test('lifecycle start choice selects task default and all reviewed tasks complete the node', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-lifecycle-flow-'));
  const flowFile = path.join(packageRoot, 'assets', 'flows', 'lifecycle-smoke.yaml');
  try {
    const flow = `version: 2
name: lifecycle-smoke
title: Lifecycle smoke
nodes:
  - id: split
    name: 拆分任务
    type: agent
    lifecycle:
      routing:
        - id: implementation-task-registration
          trigger: 拆分方案确认后登记任务。
          then: { action: task.register, input: { targetNode: implement } }
    instructions: 登记任务。
  - id: implement
    name: 执行任务
    type: agent
    dependsOn: [split]
    lifecycle:
      start:
        interactions:
          - id: defaultExecution
            type: select
            label: 未单独指定执行方式的任务，默认如何执行？
            required: true
            options:
              - { value: inline, label: 当前主 Agent 执行 }
              - { value: subagent, label: 派给子代理执行 }
      routing:
        - on: { event: task-ready, id: implementation-task-registration }
          then: { action: task.dispatch, input: { selection: per-task, default: answers.defaultExecution, allowed: [inline, subagent] } }
      completion:
        mode: all-tasks-reviewed
    instructions: 执行已登记任务。
`;
    await writeFile(flowFile, flow, 'utf8');
    const init = cli(root, 'init', '--flows', 'lifecycle-smoke', '--default-flow', 'lifecycle-smoke', '--docs-root', 'docs');
    assert.equal(init.status, 0, init.text);
    const started = cli(root, 'task', 'start', 'demo', '--title', '生命周期验证');
    assert.equal(started.status, 0, started.text);
    const added = cli(root, 'task', 'add', 'split', '--title', '默认执行方式 task');
    assert.equal(added.status, 0, added.text);
    assert.equal(added.json.sourceRouteId, 'implementation-task-registration');
    const taskId = added.json.message.match(/任务已登记：([^\s]+)/)[1];
    assert.equal(cli(root, 'node', 'complete', 'split').status, 0);

    const prompt = cli(root, 'node', 'prompt', 'implement');
    assert.equal(prompt.status, 0, prompt.text);
    assert.match(prompt.text, /未单独指定执行方式的任务/);
    assert.match(prompt.text, /inline/);
    assert.match(prompt.text, /subagent/);
    assert.equal(cli(root, 'node', 'input', 'implement', '--answers-json', '{"defaultExecution":"inline"}').status, 0);

    const dispatched = cli(root, 'task', 'dispatch', taskId);
    assert.equal(dispatched.status, 0, dispatched.text);
    assert.match(dispatched.text, /已标记为内联执行/);
    assert.equal(dispatched.json.sourceRouteId, 'implementation-task-registration');
    const shown = cli(root, 'task', 'show', taskId);
    assert.equal(shown.status, 0, shown.text);
    assert.equal(shown.json.task.execution.mode, 'inline');
    assert.equal(shown.json.task.sourceRouteId, 'implementation-task-registration');
    assert.equal(cli(root, 'task', 'list').json[0].sourceRouteId, 'implementation-task-registration');

    await mkdir(path.dirname(path.join(root, shown.json.task.resultFile)), { recursive: true });
    await writeFile(path.join(root, shown.json.task.resultFile), '# 任务结果\n已完成。\n', 'utf8');
    assert.equal(cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', '完成').status, 0);
    assert.equal(cli(root, 'task', 'review', taskId, '--pass', '--note', '通过').status, 0);
    const check = cli(root, 'task', 'check');
    assert.equal(check.status, 0, check.text);
    assert.equal(check.json.flowStatus, 'completed');
  } finally {
    await cleanupWorkspace(root);
    await rm(flowFile, { force: true });
  }
});

test('lifecycle user-explicit prompt stays in the node and routing applies the declared branch', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-lifecycle-routing-'));
  const flowFile = path.join(packageRoot, 'assets', 'flows', 'lifecycle-routing-smoke.yaml');
  try {
    await writeFile(flowFile, `version: 2
name: lifecycle-routing-smoke
title: Lifecycle routing smoke
nodes:
  - id: discuss
    name: 多轮讨论
    type: agent
    lifecycle:
      completion:
        mode: user-explicit
      routing:
        - when: { result.status: passed }
          then: { action: node.pause }
    instructions: 讨论节点。
`, 'utf8');
    const init = cli(root, 'init', '--flows', 'lifecycle-routing-smoke', '--default-flow', 'lifecycle-routing-smoke', '--docs-root', 'docs');
    assert.equal(init.status, 0, init.text);
    assert.equal(cli(root, 'task', 'start', 'demo', '--title', '多轮讨论').status, 0);
    const prompt = cli(root, 'node', 'prompt', 'discuss');
    assert.equal(prompt.status, 0, prompt.text);
    assert.match(prompt.text, /用户回答问题后继续留在当前节点/);
    const completed = cli(root, 'node', 'complete', 'discuss', '--result-json', '{"status":"passed"}');
    assert.equal(completed.status, 0, completed.text);
    assert.equal(completed.json.status, 'blocked');
  } finally {
    await cleanupWorkspace(root);
    await rm(flowFile, { force: true });
  }
});

test('task manual inline override is rejected when lifecycle policy only allows subagent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-lifecycle-allowed-'));
  const flowFile = path.join(packageRoot, 'assets', 'flows', 'lifecycle-allowed-smoke.yaml');
  try {
    await writeFile(flowFile, `version: 2
name: lifecycle-allowed-smoke
title: Lifecycle allowed smoke
nodes:
  - id: split
    name: 拆分任务
    type: agent
    lifecycle:
      routing:
        - id: implementation-task-registration
          trigger: 拆分方案确认后登记任务。
          then: { action: task.register, input: { targetNode: implement } }
  - id: implement
    name: 执行任务
    type: agent
    dependsOn: [split]
    lifecycle:
      start:
        interactions:
          - id: defaultExecution
            type: select
            label: 默认执行方式
            required: true
            options: [{ value: subagent, label: 子代理 }]
      routing:
        - on: { event: task-ready, id: implementation-task-registration }
          then: { action: task.dispatch, input: { selection: per-task, default: answers.defaultExecution, allowed: [subagent] } }
      completion: { mode: all-tasks-reviewed }
`, 'utf8');
    assert.equal(cli(root, 'init', '--flows', 'lifecycle-allowed-smoke', '--default-flow', 'lifecycle-allowed-smoke', '--docs-root', 'docs').status, 0);
    assert.equal(cli(root, 'task', 'start', 'demo', '--title', '执行方式限制').status, 0);
    const added = cli(root, 'task', 'add', 'split', '--title', '受限执行方式任务');
    assert.equal(added.status, 0, added.text);
    const taskId = added.json.message.match(/任务已登记：([^\s]+)/)[1];
    assert.equal(cli(root, 'node', 'complete', 'split').status, 0);
    assert.equal(cli(root, 'node', 'input', 'implement', '--answers-json', '{"defaultExecution":"subagent"}').status, 0);

    const dispatched = cli(root, 'task', 'dispatch', taskId, '--manual');
    assert.equal(dispatched.status, 1);
    assert.match(dispatched.text, /inline.*allowed/);
    const task = cli(root, 'task', 'show', taskId);
    assert.equal(task.json.task.status, 'pending', '非法覆盖不能启动 task');
  } finally {
    await cleanupWorkspace(root);
    await rm(flowFile, { force: true });
  }
});
