import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { onLifecycle } from '../dist/hooks/index.js';
import { runOperation } from '../dist/runtime/client.js';
import { startRuntime } from '../dist/runtime/index.js';
import { readLedger } from '../dist/storage/ledger/index.js';

async function createTaskRun(root, taskId, runId) {
  const ledgerPath = 'tasks.json';
  await runOperation(root, ledgerPath, { type: 'initialize', designId: 'design', flow: 'standard', nodes: [] });
  await runOperation(root, ledgerPath, { type: 'addTask', task: {
    id: taskId, nodeId: 'implementation', title: '实现功能', dependsOn: [], resultFile: 'result.md',
    execution: { mode: 'subagent', agent: 'auto' },
  } });
  await runOperation(root, ledgerPath, { type: 'dispatchIntent', taskId, runId });
  return ledgerPath;
}

test('DSH 原生子代理重复心跳只产生一次派发事件并记录 dsh 身份', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-lifecycle-dsh-'));
  const events = [];
  const unsubscribe = onLifecycle(event => events.push(event));
  const runtime = await startRuntime(root, { idleTimeoutMs: 0 });
  try {
    const ledgerPath = 'tasks.json';
    await runOperation(root, ledgerPath, { type: 'initialize', designId: 'design', flow: 'standard', nodes: [] });
    await runOperation(root, ledgerPath, { type: 'addTask', task: {
      id: 'task-1', nodeId: 'implementation', title: '实现功能', dependsOn: [], resultFile: 'result.md',
      execution: { mode: 'subagent', agent: 'auto' },
    } });
    await runOperation(root, ledgerPath, { type: 'dispatchIntent', taskId: 'task-1', runId: 'run-dsh-1' });

    const heartbeat = {
      type: 'progress', taskId: 'task-1', runId: 'run-dsh-1', message: 'DSH 子代理正在运行',
      source: 'host', hostStatus: 'running', sessionId: 'child-42',
    };
    await runOperation(root, ledgerPath, heartbeat);
    await runOperation(root, ledgerPath, heartbeat);

    const dispatched = events.filter(event => event.type === 'task.dispatched');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].runId, 'run-dsh-1');
    assert.equal(dispatched[0].agent, 'dsh');
    const ledger = await readLedger(path.join(root, ledgerPath));
    assert.equal(ledger.tasks[0].runtimes[0].agent, 'dsh');
    assert.equal(ledger.tasks[0].runtimes[0].sessionRef.kind, 'dsh-subagent');
  } finally {
    unsubscribe();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('重复 markRunning 同一运行不重复派发事件或追加运行记录', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-lifecycle-mark-running-'));
  const events = [];
  const unsubscribe = onLifecycle(event => events.push(event));
  const runtime = await startRuntime(root, { idleTimeoutMs: 0 });
  try {
    const ledgerPath = await createTaskRun(root, 'task-1', 'run-mark-1');
    const sessionRef = { kind: 'dsh-headless', sessionId: 'session-1', workspaceRoot: root };
    const markRunning = { type: 'markRunning', taskId: 'task-1', runId: 'run-mark-1', sessionRef };
    await runOperation(root, ledgerPath, markRunning);
    await runOperation(root, ledgerPath, markRunning);

    assert.equal(events.filter(event => event.type === 'task.dispatched').length, 1);
    const ledger = await readLedger(path.join(root, ledgerPath));
    assert.equal(ledger.tasks[0].runtimes.length, 1);
  } finally {
    unsubscribe();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('首次宿主心跳直接观察到 completed 时仍记录运行态转换事件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-lifecycle-completed-first-'));
  const events = [];
  const unsubscribe = onLifecycle(event => events.push(event));
  const runtime = await startRuntime(root, { idleTimeoutMs: 0 });
  try {
    const ledgerPath = await createTaskRun(root, 'task-1', 'run-completed-first');
    await runOperation(root, ledgerPath, {
      type: 'progress', taskId: 'task-1', runId: 'run-completed-first', message: '子代理已完成',
      source: 'host', hostStatus: 'completed', sessionId: 'child-9',
    });

    const dispatched = events.filter(event => event.type === 'task.dispatched');
    assert.equal(dispatched.length, 1);
    assert.equal(dispatched[0].runId, 'run-completed-first');
    assert.equal(dispatched[0].agent, 'dsh');
  } finally {
    unsubscribe();
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
