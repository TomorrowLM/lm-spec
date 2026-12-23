import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as ledgerModule from '../dist/controller/operations.js';
import * as ledgerStore from '../dist/storage/ledger/index.js';
import * as taskStatusModule from '../dist/tasks/status.js';

test('运行 ID 防止旧运行提交并保留未确认的启动记录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-spec-run-id-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, root);
    let ledger = ledgerModule.createLedger('design', 'standard', []);
    assert.equal(ledger.schemaVersion, 2);
    await mkdir(join(root, 'tasks'));
    await writeFile(join(root, 'tasks/t.md'), '# Task\n');
    ledger = await apply(ledger, { type: 'addTask', task: { id: 't', nodeId: 'implementation', title: 'Task', dependsOn: [], task: 'tasks/t.md', resultFile: 'results/t.md', execution: { mode: 'inline', agent: 'auto' } } });
    assert.equal(ledger.tasks[0].attempt, undefined);
    assert.equal(ledger.tasks[0].maxAttempts, undefined);
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 't', runId: 'run-first' });
    assert.equal(ledger.tasks[0].dispatch, undefined);
    assert.equal(ledger.tasks[0].runtimes[0].id, 'run-first');
    assert.equal(ledger.tasks[0].runtimes[0].status, 'starting');
    await assert.rejects(() => apply(ledger, { type: 'dispatchIntent', taskId: 't', runId: 'run-again' }), /pending/);
    ledger = await apply(ledger, { type: 'markRunning', taskId: 't', runId: 'run-first', sessionRef: { kind: 'manual' } });
    await mkdir(join(root, 'results'));
    await writeFile(join(root, 'results/t.md'), 'first result');
    await assert.rejects(() => apply(ledger, { type: 'submit', taskId: 't', runId: 'old-run', verdict: { status: 'succeeded', summary: 'old', reason: '' } }), /运行|run/i);
    ledger = await apply(ledger, { type: 'submit', taskId: 't', runId: 'run-first', verdict: { status: 'succeeded', summary: 'ok', reason: '' } });
    ledger = await apply(ledger, { type: 'review', taskId: 't', passed: false, actor: 'main', note: 'fix' });
    assert.deepEqual(ledger.tasks[0].reworks[0], { id: 'rework-1', status: 'requested' });
    ledger = await apply(ledger, { type: 'reworkIntent', taskId: 't', runId: 'run-rework', resultFile: 'results/t.md', maxAttempts: 3 });
    assert.equal(ledger.tasks[0].runtimes.at(-1).reworkId, 'rework-1');
    assert.equal(ledger.tasks[0].runtimes.at(-1).iteration, undefined);
    await assert.rejects(() => apply(ledger, { type: 'submit', taskId: 't', runId: 'run-first', verdict: { status: 'succeeded', summary: 'stale', reason: '' } }), /运行|run/i);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('节点输入校验必填项与选项，并保存规范化回答到账本', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-spec-node-input-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, root);
    let ledger = ledgerModule.createLedger('design', 'bugfix', [{
      id: 'bug-analysis', type: 'agent', status: 'ready',
      resources: { mode: 'choose', items: [{ type: 'skill', name: 'gitnexus' }, { type: 'mcp', name: 'yunxiao' }] },
      resourceSelection: { mode: 'choose', skills: [{ name: 'gitnexus' }], mcp: [{ server: 'yunxiao' }], tools: [], order: ['skill:gitnexus', 'mcp:yunxiao'] },
      userInputs: [{ id: 'workItemId', label: '云效工作项 ID', type: 'text', required: true, whenResourceSelected: 'mcp:yunxiao' }],
    }]);
    ledger = await apply(ledger, {
      type: 'setNodeInputs', nodeId: 'bug-analysis', answers: { resources: ['mcp:yunxiao', 'skill:gitnexus'] },
    });
    assert.deepEqual(ledger.nodes[0].inputAnswers, { resources: ['mcp:yunxiao', 'skill:gitnexus'] }, '资源选择可先单独提交，随后再回答条件输入');
    await assert.rejects(() => apply(ledger, {
      type: 'setNodeInputs', nodeId: 'bug-analysis', answers: { workItemId: '1234', resources: ['mcp:unknown'] },
    }), /未声明的资源/);
    const skipped = await apply(ledger, {
      type: 'setNodeInputs', nodeId: 'bug-analysis', answers: { resources: ['none'] },
    });
    assert.deepEqual(skipped.nodes[0].inputAnswers, { resources: ['none'] }, '未选择云效时不强制要求工作项 ID');
    await assert.rejects(() => apply(ledger, { type: 'completeNode', nodeId: 'bug-analysis', outputs: [] }), /缺少必填用户输入/);
    ledger = await apply(ledger, {
      type: 'setNodeInputs', nodeId: 'bug-analysis',
      answers: { workItemId: '1234, 1235', resources: ['mcp:yunxiao', 'skill:gitnexus'] },
    });
    assert.deepEqual(ledger.nodes[0].inputAnswers, { workItemId: '1234, 1235', resources: ['mcp:yunxiao', 'skill:gitnexus'] });
    assert.ok(ledger.nodes[0].inputAnswersAt);
    ledger = await apply(ledger, { type: 'completeNode', nodeId: 'bug-analysis', outputs: [] });
    assert.equal(ledger.nodes[0].status, 'completed');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('任务进度只能更新当前运行，工具调用期间记录等待返回，完成后拒绝旧心跳', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-spec-task-progress-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, root);
    let ledger = ledgerModule.createLedger('design', 'standard', []);
    ledger = await apply(ledger, { type: 'addTask', task: { id: 't', nodeId: 'implementation', title: 'Task', dependsOn: [], resultFile: 'results/t.md', execution: { mode: 'subagent', agent: 'copilot' } } });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 't', runId: 'run-current' });
    ledger = await apply(ledger, { type: 'markRunning', taskId: 't', runId: 'run-current', sessionRef: { kind: 'copilot-chat' } });
    ledger = await apply(ledger, { type: 'progress', taskId: 't', runId: 'run-current', message: '开始实现', source: 'agent' });
    assert.deepEqual(ledger.tasks[0].runtimes[0].activity, { state: 'running', message: '开始实现', source: 'agent', updatedAt: ledger.tasks[0].runtimes[0].activity.updatedAt });
    assert.equal(taskStatusModule.taskStatusView(ledger.tasks[0]).status, 'running');
    ledger = await apply(ledger, { type: 'progress', taskId: 't', runId: 'run-current', message: 'DSH 子代理已完成', source: 'host', hostStatus: 'completed', sessionId: 'child-1' });
    assert.equal(taskStatusModule.taskStatusView(ledger.tasks[0]).status, 'completed', '宿主查询到的子代理终态应在 Agent 状态中体现');
    assert.equal(ledger.tasks[0].status, 'running', '宿主观察不能代替 Agent 提交任务结论');
    ledger = await apply(ledger, { type: 'progress', taskId: 't', runId: 'run-current', message: 'DSH 子代理仍在运行', source: 'host', hostStatus: 'running', sessionId: 'child-1' });
    assert.equal(taskStatusModule.taskStatusView(ledger.tasks[0]).status, 'running');
    ledger = await apply(ledger, { type: 'progress', taskId: 't', runId: 'run-current', message: '运行构建', source: 'agent', tool: 'npm run build' });
    assert.equal(ledger.tasks[0].runtimes[0].activity.state, 'tool-running');
    assert.equal(ledger.tasks[0].runtimes[0].activity.tool, 'npm run build');
    ledger.tasks[0].runtimes[0].activity.updatedAt = new Date(Date.now() - 60 * 60_000).toISOString();
    assert.equal(taskStatusModule.taskStatusView(ledger.tasks[0]).status, 'running', '工具运行中的状态不受心跳超时影响');
    ledger.tasks[0].runtimes[0].activity.state = 'running';
    assert.equal(taskStatusModule.taskStatusView(ledger.tasks[0]).status, 'unknown', '普通进度过期后状态未知');
    ledger.tasks[0].runtimes[0].activity.state = 'tool-running';
    await assert.rejects(() => apply(ledger, { type: 'progress', taskId: 't', runId: 'stale-run', message: '旧会话', source: 'agent' }), /运行 ID/);
    await mkdir(join(root, 'results'));
    await writeFile(join(root, 'results/t.md'), 'result');
    ledger = await apply(ledger, { type: 'submit', taskId: 't', runId: 'run-current', verdict: { status: 'succeeded', summary: 'done', reason: '' } });
    assert.equal(taskStatusModule.taskStatusView(ledger.tasks[0]).status, 'completed');
    await assert.rejects(() => apply(ledger, { type: 'progress', taskId: 't', runId: 'run-current', message: '迟到回报', source: 'agent' }), /running/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('task reset 只重置明确指定的非终态任务并保留运行历史', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-spec-task-reset-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, root);
    let ledger = ledgerModule.createLedger('design', 'standard', []);
    for (const id of ['task-0001', 'task-0002', 'task-0003', 'task-0004']) {
      ledger = await apply(ledger, { type: 'addTask', task: { id, nodeId: 'implementation', title: id, dependsOn: [], resultFile: `results/${id}.md`, execution: { mode: 'subagent', agent: 'copilot' } } });
    }
    Object.assign(ledger.tasks[0], { status: 'reviewed', runtimes: [{ id: 'run-1', status: 'succeeded', startedAt: '2026-01-01T00:00:00.000Z' }] });
    Object.assign(ledger.tasks[1], { status: 'blocked', diagnostic: 'dispatch failed', runtimes: [{ id: 'run-2', status: 'blocked', startedAt: '2026-01-01T00:00:00.000Z' }] });
    Object.assign(ledger.tasks[2], { status: 'running', runtimes: [{ id: 'run-3', status: 'running', startedAt: '2026-01-01T00:00:00.000Z', sessionRef: { kind: 'copilot' } }] });
    const firstBefore = structuredClone(ledger.tasks[0]);
    const historiesBefore = ledger.tasks.slice(1).map(task => structuredClone(task.runtimes));

    ledger = await apply(ledger, { type: 'resetTasks', taskIds: ['task-0002', 'task-0003', 'task-0004'], note: '用户请求初始化任务状态' });

    assert.deepEqual(ledger.tasks[0], firstBefore, '未指定的 task-0001 完全不变');
    assert.deepEqual(ledger.tasks.slice(1).map(task => task.status), ['pending', 'pending', 'pending']);
    assert.deepEqual(ledger.tasks.slice(1).map(task => task.runtimes), historiesBefore, '已有运行记录保持原样');
    assert.deepEqual(ledger.tasks.slice(1).map(task => task.resetHistory?.at(-1)?.from), ['blocked', 'running', 'pending']);
    assert.ok(ledger.tasks.slice(1).every(task => task.resetHistory?.at(-1)?.note === '用户请求初始化任务状态'));
    assert.equal(ledgerModule.taskSession(ledger.tasks[2]), undefined, '重置后的 pending 任务不复用旧运行会话');
    await assert.rejects(() => apply(ledger, { type: 'resetTasks', taskIds: ['task-0001'], note: '不允许重置已审查任务' }), /pending、running 或 blocked/);

    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'task-0003', runId: 'run-4' });
    assert.equal(ledgerModule.taskSession(ledger.tasks[2]), undefined, '新 run 启动前不暴露历史会话');
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'task-0003', runId: 'run-4', sessionRef: { kind: 'copilot-chat', launchedAt: '2026-01-02T00:00:00.000Z' } });
    assert.equal(ledger.tasks[2].runtimes.at(-1).id, 'run-4');
    assert.equal(ledger.tasks[2].runtimes.at(-1).status, 'running');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('starting 运行收到当前 Agent 进度后进入 running', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-spec-starting-progress-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, root);
    let ledger = ledgerModule.createLedger('design', 'standard', []);
    ledger = await apply(ledger, { type: 'addTask', task: { id: 't', nodeId: 'implementation', title: 'Task', dependsOn: [], resultFile: 'results/t.md', execution: { mode: 'subagent', agent: 'copilot' } } });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 't', runId: 'run-starting' });
    ledger = await apply(ledger, { type: 'progress', taskId: 't', runId: 'run-starting', message: '开始执行', source: 'agent' });
    assert.equal(ledger.tasks[0].runtimes[0].status, 'running');
    assert.equal(ledger.tasks[0].runtimes[0].activity.message, '开始执行');
    ledger = await apply(ledger, { type: 'block', taskId: 't', reason: 'Agent 启动失败' });
    assert.equal(ledger.tasks[0].status, 'blocked');
    assert.equal(ledger.tasks[0].runtimes[0].status, 'blocked');
    assert.equal(ledger.tasks[0].activity, undefined);
    assert.equal(ledger.tasks[0].runtimes[0].activity, undefined);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('task execution config 支持跨仓库互不重叠的 subagent 并行范围', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-spec-task-execution-'));
  const externalRoots = ['task-0002', 'task-0003', 'task-0004'].map(id => join(root, '..', `${id}-external`));
  try {
    for (const externalRoot of externalRoots) await mkdir(externalRoot, { recursive: true });
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, root);
    let ledger = ledgerModule.createLedger('design', 'standard', []);
    for (const id of ['task-0001', 'task-0002', 'task-0003', 'task-0004']) {
      ledger = await apply(ledger, { type: 'addTask', task: { id, nodeId: 'implementation', title: id, dependsOn: [], resultFile: `results/${id}.md`, execution: { mode: id === 'task-0001' ? 'inline' : 'subagent', agent: 'auto', parallel: false } } });
    }
    Object.assign(ledger.tasks[0], { status: 'reviewed', runtimes: [{ id: 'run-1', status: 'succeeded', startedAt: '2026-01-01T00:00:00.000Z' }] });
    const firstBefore = structuredClone(ledger.tasks[0]);

    ledger = await apply(ledger, { type: 'configureTasks', note: '用户要求子代理并行', tasks: externalRoots.map((scope, index) => ({ taskId: `task-000${index + 2}`, mode: 'subagent', parallel: true, writeScope: [scope] })) });

    assert.deepEqual(ledger.tasks[0], firstBefore, 'task-0001 未变化');
    for (let index = 1; index < 4; index++) {
      assert.deepEqual(ledger.tasks[index].execution, { mode: 'subagent', agent: 'auto', parallel: true });
      assert.deepEqual(ledger.tasks[index].writeScope, [await realpath(externalRoots[index - 1])]);
      assert.equal(ledger.tasks[index].executionHistory.at(-1).previousExecution.parallel, false);
    }
    await mkdir(join(externalRoots[0], 'nested'));
    await assert.rejects(() => apply(ledger, { type: 'configureTasks', note: '重复范围不得并行', tasks: [
      { taskId: 'task-0002', mode: 'subagent', parallel: true, writeScope: [externalRoots[0]] },
      { taskId: 'task-0003', mode: 'subagent', parallel: true, writeScope: [join(externalRoots[0], 'nested')] },
    ] }), /修改范围冲突/);
  } finally {
    await rm(root, { recursive: true, force: true });
    for (const externalRoot of externalRoots) await rm(externalRoot, { recursive: true, force: true });
  }
});

test('design 账本使用新字段并从运行记录恢复会话', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'lm-spec-design-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, workspace);
    let ledger = ledgerModule.createLedger('design-1', 'standard', []);
    assert.equal(ledger.designId, 'design-1');
    assert.equal(ledger.changeId, undefined);
    ledger = await apply(ledger, { type: 'addTask', task: { id: 'one', nodeId: 'implementation', title: 'One', dependsOn: [], resultFile: 'results/one.md', execution: { mode: 'inline', agent: 'auto' } } });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'one' });
    const sessionRef = { kind: 'manual', host: 'unknown' };
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'one', sessionRef });
    assert.equal(ledger.tasks[0].executor, undefined);
    assert.equal(ledger.tasks[0].sessionRef, undefined);
    assert.equal(ledger.tasks[0].reworkCount, undefined);
    assert.equal(ledger.tasks[0].runtimes[0].agent, undefined);
    assert.deepEqual(ledger.tasks[0].runtimes[0].sessionRef, sessionRef);
    let unknown = ledgerModule.createLedger('other', 'standard', []);
    unknown = await apply(unknown, { type: 'addTask', task: { id: 'other', nodeId: 'implementation', title: 'Other', dependsOn: [], resultFile: 'results/other.md', execution: { mode: 'subagent', agent: 'auto' } } });
    unknown = await apply(unknown, { type: 'dispatchIntent', taskId: 'other' });
    unknown = await apply(unknown, { type: 'markRunning', taskId: 'other', sessionRef: { kind: 'unknown-host' } });
    assert.equal(unknown.tasks[0].runtimes[0].agent, undefined);
    const legacyFile = join(workspace, 'legacy.json');
    await writeFile(legacyFile, JSON.stringify({ schemaVersion: 1, revision: 0, changeId: 'old-design', flow: 'standard', nodes: [], tasks: [{ id: 'old', sessionRef }] }));
    const legacy = await ledgerStore.readLedger(legacyFile);
    assert.equal(legacy.designId, 'old-design');
    assert.deepEqual(ledgerModule.taskSession(legacy.tasks[0]), sessionRef);
    assert.equal(ledgerModule.taskReworkCount({ reworkCount: 2 }), 2);
    assert.equal(ledgerModule.taskReworkCount({ reworkCount: 5, reworks: [] }), 0);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('接受 subagent 并拒绝旧的 multi-window 执行方式', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'lm-spec-mode-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, workspace);
    let ledger = ledgerModule.createLedger('change', 'standard', []);
    const task = (id, mode) => ({ id, nodeId: 'implement', title: id, dependsOn: [], executor: 'dsh', resultFile: `results/${id}.md`, execution: { mode, agent: 'dsh' } });
    ledger = await apply(ledger, { type: 'addTask', task: task('new', 'subagent') });
    assert.equal(ledger.tasks[0].execution.mode, 'subagent');
    await assert.rejects(() => apply(ledger, { type: 'addTask', task: task('old', 'multi-window') }), /执行方式无效/);
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

test('task completion, review, dependency and rework enforce the agreed lifecycle', async () => {
  assert.equal(typeof ledgerModule.createLedger, 'function', 'controller must expose createLedger');
  assert.equal(typeof ledgerModule.applyOperation, 'function', 'controller must expose applyOperation');
  const workspace = await mkdtemp(join(tmpdir(), 'lm-spec-ledger-'));
  try {
    await mkdir(join(workspace, 'results'));
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, workspace);
    let ledger = ledgerModule.createLedger('change-1', 'standard', []);
    ledger = await apply(ledger, { type: 'addTask', task: { id: 'first', nodeId: 'implement', title: 'First', dependsOn: [], executor: 'dsh', resultFile: 'results/first.md' } });
    ledger = await apply(ledger, { type: 'addTask', task: { id: 'second', nodeId: 'implement', title: 'Second', dependsOn: ['first'], executor: 'dsh', resultFile: 'results/second.md' } });
    await assert.rejects(() => apply(ledger, { type: 'dispatchIntent', taskId: 'second' }), /depend|依赖/i);
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'first' });
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 'session-1' } });
    await writeFile(join(workspace, 'results/first.md'), '  ');
    ledger = await apply(ledger, { type: 'submit', taskId: 'first', attempt: 1, verdict: { status: 'succeeded', summary: 'Implemented', reason: '', artifacts: [] } });
    assert.equal(ledger.tasks.find(t => t.id === 'first').status, 'blocked');
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 'session-1' } });
    await writeFile(join(workspace, 'results/first.md'), 'Implementation report');
    ledger = await apply(ledger, { type: 'submit', taskId: 'first', attempt: 1, verdict: { status: 'succeeded', summary: 'Implemented', reason: '', artifacts: [] } });
    assert.equal(ledger.tasks.find(t => t.id === 'first').status, 'completed');
    await assert.rejects(() => apply(ledger, { type: 'dispatchIntent', taskId: 'second' }), /depend|依赖/i);
    await assert.rejects(() => apply(ledger, { type: 'review', taskId: 'first', passed: true, actor: 'child', note: 'ok' }), /main|主/i);
    ledger = await apply(ledger, { type: 'review', taskId: 'first', passed: true, actor: 'main', note: 'verified' });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'second' });
    assert.equal(ledger.tasks.find(t => t.id === 'second').status, 'running');
    await assert.rejects(() => apply(ledger, { type: 'submit', taskId: 'second', attempt: 0, verdict: { status: 'succeeded', summary: 'old', reason: '', artifacts: [] } }), /attempt|迭代/i);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});

test('并行任务必须声明互不重叠的修改范围', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-spec-parallel-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, root);
    let ledger = ledgerModule.createLedger('change', 'standard', []);
    const task = (id, scope) => ({ id, nodeId: 'implement', title: id, task: `tasks/${id}.md`, dependsOn: [], executor: 'dsh', resultFile: `results/${id}.md`, writeScope: scope, execution: { mode: 'subagent', agent: 'dsh', parallel: true } });
    for (const item of [task('a', ['src/a']), task('b', ['src/b']), task('c', ['src/a/child'])]) ledger = await apply(ledger, { type: 'addTask', task: item });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'a' });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'b' });
    await assert.rejects(() => apply(ledger, { type: 'dispatchIntent', taskId: 'c' }), /范围冲突/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('new task scheduling and rework keep explicit state and session history', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'lm-spec-new-ledger-'));
  try {
    await mkdir(join(workspace, 'results'));
    await mkdir(join(workspace, 'tasks'));
    await writeFile(join(workspace, 'tasks/first.md'), '# first\n');
    await writeFile(join(workspace, 'tasks/second.md'), '# second\n');
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, workspace);
    let ledger = ledgerModule.createLedger('change', 'standard', []);
    const make = (id, parallel = false) => ({ id, nodeId: 'implement', title: id, task: `tasks/${id}.md`, dependsOn: [], executor: 'dsh', resultFile: `results/${id}.md`, execution: { mode: 'subagent', agent: 'auto', parallel } });
    ledger = await apply(ledger, { type: 'addTask', task: make('first') });
    ledger = await apply(ledger, { type: 'addTask', task: make('second', true) });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'first' });
    await assert.rejects(() => apply(ledger, { type: 'dispatchIntent', taskId: 'second' }), /并行|串行/);
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 's1', workspaceRoot: workspace } });
    await writeFile(join(workspace, 'results/first.md'), 'done');
    ledger = await apply(ledger, { type: 'submit', taskId: 'first', runId: ledger.tasks[0].runtimes.at(-1).id, verdict: { status: 'succeeded', summary: 'done', reason: '' } });
    ledger = await apply(ledger, { type: 'review', taskId: 'first', passed: false, actor: 'main', note: 'fix' });
    assert.equal(ledger.tasks[0].attempt, undefined);
    assert.equal(ledger.tasks[0].reworks.length, 1);
    assert.equal(ledger.tasks[0].currentRework, 'rework-1');
    assert.equal(ledger.tasks[0].reworkCount, undefined);
    assert.equal(ledger.tasks[0].runtimes[0].agent, 'dsh');
    await assert.rejects(() => apply(ledger, { type: 'reworkIntent', taskId: 'first', resultFile: 'results/first.md' }), /runId is required/);
    assert.equal(ledger.tasks[0].runtimes.length, 1, '缺少 runId 时不写入预留记录');
    ledger = await apply(ledger, { type: 'reworkIntent', taskId: 'first', runId: 'run-rework-1', resultFile: 'results/first.md' });
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'first', runId: 'run-rework-1', sessionRef: { kind: 'dsh-headless', sessionId: 's1', workspaceRoot: workspace } });
    assert.equal(ledger.tasks[0].runtimes.at(-1).reworkId, 'rework-1');
    assert.equal(ledger.tasks[0].resultFile, 'results/first.md');
    const stale = await apply(ledger, { type: 'submit', taskId: 'first', runId: ledger.tasks[0].runtimes.at(-1).id, verdict: { status: 'succeeded', summary: 'done', reason: '' } });
    assert.equal(stale.tasks[0].status, 'blocked');
    ledger = await apply(stale, { type: 'markRunning', taskId: 'first', runId: 'run-rework-1', sessionRef: { kind: 'dsh-headless', sessionId: 's1', workspaceRoot: workspace } });
    await writeFile(join(workspace, 'results/first.md'), 'done with fix');
    ledger = await apply(ledger, { type: 'submit', taskId: 'first', runId: ledger.tasks[0].runtimes.at(-1).id, verdict: { status: 'succeeded', summary: 'fixed', reason: '' } });
    ledger = await apply(ledger, { type: 'review', taskId: 'first', passed: false, actor: 'main', note: 'second fix' });
    assert.equal(ledger.tasks[0].currentRework, 'rework-2');
    assert.equal(ledger.tasks[0].reworks.length, 2);
    assert.equal(ledger.tasks[0].attempt, undefined);
    const capped = await apply(ledger, { type: 'reworkIntent', taskId: 'first', runId: 'run-cap', maxAttempts: 2, resultFile: 'results/first.md' });
    assert.equal(capped.tasks[0].status, 'blocked');
    assert.match(capped.tasks[0].diagnostic, /最大迭代次数/);
    await assert.rejects(() => apply(capped, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 's1', workspaceRoot: workspace } }), /返工/);
    ledger = await apply(ledger, { type: 'reworkIntent', taskId: 'first', runId: 'run-rework-2', resultFile: 'results/first.md' });
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'first', runId: 'run-rework-2', sessionRef: { kind: 'dsh-headless', sessionId: 's1', workspaceRoot: workspace } });
    await writeFile(join(workspace, 'results/first.md'), 'done with second fix');
    ledger = await apply(ledger, { type: 'submit', taskId: 'first', runId: ledger.tasks[0].runtimes.at(-1).id, verdict: { status: 'succeeded', summary: 'fixed again', reason: '' } });
    ledger = await apply(ledger, { type: 'review', taskId: 'first', passed: true, actor: 'main', note: 'verified' });
    assert.equal(ledger.tasks[0].currentRework, undefined);
    assert.equal(ledger.tasks[0].reworks[1].status, 'reviewed');
  } finally { await rm(workspace, { recursive: true, force: true }); }
});
