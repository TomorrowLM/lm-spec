import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyOperation, createLedger } from '../dist/controller/operations.js';

test('reworkIntent 先登记 starting runId，再允许同一运行完成回写', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-rework-intent-'));
  const apply = (ledger, operation) => applyOperation(ledger, operation, root);
  try {
    let ledger = createLedger('design', 'standard', []);
    await mkdir(path.join(root, 'tasks'), { recursive: true });
    await writeFile(path.join(root, 'tasks', 'task-1.md'), '# 实现任务\n原始要求\n');
    ledger = await apply(ledger, { type: 'addTask', task: {
      id: 'task-1', nodeId: 'implementation', title: '实现', dependsOn: [], task: 'tasks/task-1.md', resultFile: 'results/task-1.md',
      execution: { mode: 'inline', agent: 'auto' },
    } });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'task-1', runId: 'run-first' });
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'task-1', runId: 'run-first', sessionRef: { kind: 'manual' } });
    await mkdir(path.join(root, 'results'), { recursive: true });
    await writeFile(path.join(root, 'results', 'task-1.md'), 'first result');
    ledger = await apply(ledger, { type: 'submit', taskId: 'task-1', runId: 'run-first', verdict: { status: 'succeeded', summary: '初次完成', reason: '' } });
    ledger = await apply(ledger, { type: 'review', taskId: 'task-1', passed: false, actor: 'main', note: '补充内容' });

    const external = structuredClone(ledger);
    external.tasks[0].runtimes[0].sessionRef = { kind: 'dsh-headless', sessionId: 'session-1', workspaceRoot: root };
    const unsafe = await apply(external, { type: 'rework', taskId: 'task-1', resumeConfirmed: true, resultFile: 'results/task-1.md' });
    assert.equal(unsafe.tasks[0].status, 'blocked');
    assert.match(unsafe.tasks[0].diagnostic, /适配器核验/);
    assert.equal(unsafe.tasks[0].runtimes.length, 1, '旧操作不能绕过宿主握手创建外部运行');

    ledger = await apply(ledger, { type: 'reworkIntent', taskId: 'task-1', runId: 'run-rework', maxAttempts: 3, resultFile: 'results/task-1.md' });
    assert.equal(ledger.tasks[0].status, 'running');
    assert.equal(ledger.tasks[0].runtimes.at(-1).id, 'run-rework');
    assert.equal(ledger.tasks[0].runtimes.at(-1).status, 'starting');
    assert.equal(ledger.tasks[0].runtimes.at(-1).reworkId, 'rework-1');

    ledger = await apply(ledger, { type: 'markRunning', taskId: 'task-1', runId: 'run-rework', sessionRef: { kind: 'manual' } });
    assert.equal(ledger.tasks[0].runtimes.at(-1).status, 'running');
    await writeFile(path.join(root, 'results', 'task-1.md'), 'revised result');
    ledger = await apply(ledger, { type: 'submit', taskId: 'task-1', runId: 'run-rework', verdict: { status: 'succeeded', summary: '返工完成', reason: '' } });
    assert.equal(ledger.tasks[0].status, 'completed');
    assert.equal((await readFile(path.join(root, 'results', 'task-1.md'), 'utf8')), 'revised result');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
