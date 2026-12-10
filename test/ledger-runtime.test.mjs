import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let ledgerModule;
let ledgerStore;
try {
  ledgerModule = await import('../src/controller/operations.ts');
  ledgerStore = await import('../src/storage/ledger/index.ts');
} catch (error) {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error;
  ledgerModule = {};
  ledgerStore = {};
}

test('运行 ID 防止旧运行提交并保留未确认的启动记录', async () => {
  const root = await mkdtemp(join(tmpdir(), 'lm-spec-run-id-'));
  try {
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, root);
    let ledger = ledgerModule.createLedger('design', 'standard', []);
    assert.equal(ledger.schemaVersion, 2);
    ledger = await apply(ledger, { type: 'addTask', task: { id: 't', nodeId: 'implementation', title: 'Task', dependsOn: [], resultFile: 'results/t.md', execution: { mode: 'inline', agent: 'auto' } } });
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
    ledger = await apply(ledger, { type: 'review', taskId: 't', passed: false, actor: 'main', note: 'fix', reworkFile: 'reworks/t/iteration-2.md' });
    assert.equal(ledger.tasks[0].reworks[0].iteration, undefined);
    ledger = await apply(ledger, { type: 'rework', taskId: 't', runId: 'run-rework', resumeConfirmed: true, resultFile: 'results/t.md', maxAttempts: 3 });
    assert.equal(ledger.tasks[0].runtimes.at(-1).reworkId, 'rework-1');
    assert.equal(ledger.tasks[0].runtimes.at(-1).iteration, undefined);
    await assert.rejects(() => apply(ledger, { type: 'submit', taskId: 't', runId: 'run-first', verdict: { status: 'succeeded', summary: 'stale', reason: '' } }), /运行|run/i);
  } finally { await rm(root, { recursive: true, force: true }); }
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
    const apply = (ledger, operation) => ledgerModule.applyOperation(ledger, operation, workspace);
    let ledger = ledgerModule.createLedger('change', 'standard', []);
    const make = (id, parallel = false) => ({ id, nodeId: 'implement', title: id, task: `tasks/${id}.md`, dependsOn: [], executor: 'dsh', resultFile: `results/${id}.md`, execution: { mode: 'subagent', agent: 'auto', parallel } });
    ledger = await apply(ledger, { type: 'addTask', task: make('first') });
    ledger = await apply(ledger, { type: 'addTask', task: make('second', true) });
    ledger = await apply(ledger, { type: 'dispatchIntent', taskId: 'first' });
    await assert.rejects(() => apply(ledger, { type: 'dispatchIntent', taskId: 'second' }), /并行|串行/);
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 's1' } });
    await writeFile(join(workspace, 'results/first.md'), 'done');
    ledger = await apply(ledger, { type: 'submit', taskId: 'first', runId: ledger.tasks[0].runtimes.at(-1).id, verdict: { status: 'succeeded', summary: 'done', reason: '' } });
    ledger = await apply(ledger, { type: 'review', taskId: 'first', passed: false, actor: 'main', note: 'fix', reworkFile: 'reworks/first/iteration-2.md' });
    assert.equal(ledger.tasks[0].attempt, undefined);
    assert.equal(ledger.tasks[0].reworks.length, 1);
    assert.equal(ledger.tasks[0].currentRework, 'rework-1');
    assert.equal(ledger.tasks[0].reworkCount, undefined);
    assert.equal(ledger.tasks[0].runtimes[0].agent, 'dsh');
    assert.equal(ledger.tasks[0].reworks[0].task, 'reworks/first/iteration-2.md');
    const unverified = await apply(ledger, { type: 'rework', taskId: 'first', resumeConfirmed: false, resultFile: 'results/first.md' });
    assert.equal(unverified.tasks[0].status, 'blocked');
    assert.match(unverified.tasks[0].diagnostic, /无法确认原会话/);
    assert.equal(unverified.tasks[0].runtimes.length, 1);
    ledger = await apply(ledger, { type: 'rework', taskId: 'first', resumeConfirmed: true, resultFile: 'results/first.md' });
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 's1' } });
    assert.equal(ledger.tasks[0].runtimes.at(-1).reworkId, 'rework-1');
    assert.equal(ledger.tasks[0].resultFile, 'results/first.md');
    const stale = await apply(ledger, { type: 'submit', taskId: 'first', runId: ledger.tasks[0].runtimes.at(-1).id, verdict: { status: 'succeeded', summary: 'done', reason: '' } });
    assert.equal(stale.tasks[0].status, 'blocked');
    ledger = await apply(stale, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 's1' } });
    await writeFile(join(workspace, 'results/first.md'), 'done with fix');
    ledger = await apply(ledger, { type: 'submit', taskId: 'first', runId: ledger.tasks[0].runtimes.at(-1).id, verdict: { status: 'succeeded', summary: 'fixed', reason: '' } });
    ledger = await apply(ledger, { type: 'review', taskId: 'first', passed: false, actor: 'main', note: 'second fix', reworkFile: 'reworks/first/iteration-3.md' });
    assert.equal(ledger.tasks[0].currentRework, 'rework-2');
    assert.equal(ledger.tasks[0].reworks.length, 2);
    assert.equal(ledger.tasks[0].attempt, undefined);
    const capped = await apply(ledger, { type: 'rework', taskId: 'first', maxAttempts: 2, resumeConfirmed: true, resultFile: 'results/first.md' });
    assert.equal(capped.tasks[0].status, 'blocked');
    assert.match(capped.tasks[0].diagnostic, /最大迭代次数/);
    await assert.rejects(() => apply(capped, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 's1' } }), /返工.*resume/);
    ledger = await apply(ledger, { type: 'rework', taskId: 'first', resumeConfirmed: true, resultFile: 'results/first.md' });
    ledger = await apply(ledger, { type: 'markRunning', taskId: 'first', sessionRef: { kind: 'dsh-headless', sessionId: 's1' } });
    await writeFile(join(workspace, 'results/first.md'), 'done with second fix');
    ledger = await apply(ledger, { type: 'submit', taskId: 'first', runId: ledger.tasks[0].runtimes.at(-1).id, verdict: { status: 'succeeded', summary: 'fixed again', reason: '' } });
    ledger = await apply(ledger, { type: 'review', taskId: 'first', passed: true, actor: 'main', note: 'verified' });
    assert.equal(ledger.tasks[0].currentRework, undefined);
    assert.equal(ledger.tasks[0].reworks[1].status, 'reviewed');
  } finally { await rm(workspace, { recursive: true, force: true }); }
});
