import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let ledgerModule;
try {
  ledgerModule = await import('../src/ledger/index.ts');
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  ledgerModule = {};
}

test('task completion, review, dependency and rework enforce the agreed lifecycle', async () => {
  assert.equal(typeof ledgerModule.createLedger, 'function', 'ledger must expose createLedger');
  assert.equal(typeof ledgerModule.applyOperation, 'function', 'ledger must expose applyOperation');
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
