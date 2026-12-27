import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { waitForFlowChange } from '../dist/orchestration/waiter.js';
import { writeLedger as persistLedger } from '../dist/storage/ledger/index.js';

const bin = path.resolve('bin/lm-spec.js');

async function writeLedger(file, ledger) {
  // 使用真实账本的原子替换；Windows 上短暂的文件占用可重试。
  for (let attempt = 0; ; attempt++) {
    try { await persistLedger(file, ledger); return; }
    catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  }
}

test('flow wait ignores progress heartbeats and returns when a task reaches a terminal state', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-flow-wait-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
  await mkdir(path.join(root, 'docs', 'design', 'demo'), { recursive: true });
  await writeFile(path.join(root, '.spec', 'config.yaml'), [
    'version: 1', 'flows:', '  enabled: [standard]', '  default: standard',
    'output:', '  root: docs', '  features:', '    dir: features', '  design:', '    dir: design', '',
  ].join('\n'));
  await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\n');
  await writeFile(path.join(root, '.spec', 'flows', 'standard.yaml'), [
    'version: 2', 'name: standard', 'nodes:',
    '  - id: implementation', '    name: 实现任务', '    type: agent', '    lifecycle: { routing: [{ id: task-registration, trigger: 任务经确认后登记, then: { action: task.register } }, { on: { event: task-ready, id: task-registration }, then: { action: task.dispatch } }] }', '',
  ].join('\n'));
  const ledgerFile = path.join(root, 'docs', 'design', 'demo', 'tasks.json');
  const ledger = {
    schemaVersion: 2, revision: 1, designId: 'demo', flow: 'standard',
    nodes: [{ id: 'implementation', type: 'agent', status: 'running' }],
    tasks: [{
      id: 'task-0001', nodeId: 'implementation', title: '实现功能', status: 'running',
      resultFile: 'docs/design/demo/results/task-0001.md', execution: { mode: 'subagent', agent: 'dsh' },
      runtimes: [{ id: 'run-1', status: 'running', startedAt: new Date().toISOString(), activity: {
        state: 'running', source: 'agent', message: '正在执行', updatedAt: new Date().toISOString(),
      } }],
    }],
  };
  await writeLedger(ledgerFile, ledger);

  const child = spawn(process.execPath, [bin, '--cwd', root, 'flow', 'wait', '--design', 'demo', '--interval-ms', '25', '--timeout-ms', '31000'], {
    env: { ...process.env, LM_SPEC_HOME: path.join(root, '.lm-spec-home') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });

  const heartbeat = setTimeout(async () => {
    ledger.revision++;
    ledger.tasks[0].runtimes[0].activity.message = '仍在执行另一个工具';
    ledger.tasks[0].runtimes[0].activity.updatedAt = new Date().toISOString();
    await writeLedger(ledgerFile, ledger);
  }, 250);
  const completion = setTimeout(async () => {
    ledger.revision++;
    ledger.tasks[0].status = 'completed';
    ledger.tasks[0].verdict = { status: 'succeeded', summary: '实现完成', reason: '' };
    ledger.tasks[0].runtimes[0].status = 'succeeded';
    ledger.tasks[0].runtimes[0].completedAt = new Date().toISOString();
    await writeLedger(ledgerFile, ledger);
  }, 5000);

  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  clearTimeout(heartbeat);
  clearTimeout(completion);

  assert.equal(exitCode, 0, `${stdout}${stderr}`);
  const result = JSON.parse(stdout);
  assert.equal(result.reason, 'state_changed');
  assert.equal(result.tasks[0].status, 'completed');
  assert.equal(result.tasks[0].agentStatus, 'completed');
  assert.ok(result.nextActions.some(action => action.includes('task review task-0001')));
});

test('flow wait 黑盒：状态变化时省略未变化的 nextActions，--full 仍返回完整结构', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-flow-wait-delta-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
  await mkdir(path.join(root, 'docs', 'design', 'demo'), { recursive: true });
  await writeFile(path.join(root, '.spec', 'config.yaml'), [
    'version: 1', 'flows:', '  enabled: [standard]', '  default: standard',
    'output:', '  root: docs', '  features:', '    dir: features', '  changes:', '    dir: design', '',
  ].join('\n'));
  await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\n');
  await writeFile(path.join(root, '.spec', 'flows', 'standard.yaml'), [
    'version: 2', 'name: standard', 'nodes:',
    '  - id: implementation', '    name: 实现任务', '    type: agent', '    lifecycle: { routing: [{ id: task-registration, trigger: 任务经确认后登记, then: { action: task.register } }, { on: { event: task-ready, id: task-registration }, then: { action: task.dispatch } }] }', '',
  ].join('\n'));
  const ledgerFile = path.join(root, 'docs', 'design', 'demo', 'tasks.json');
  const ledger = {
    schemaVersion: 2, revision: 1, designId: 'demo', flow: 'standard',
    nodes: [{ id: 'implementation', type: 'agent', status: 'running' }],
    tasks: [{
      id: 'task-0001', nodeId: 'implementation', title: '实现功能', status: 'running',
      resultFile: 'docs/design/demo/results/task-0001.md', execution: { mode: 'subagent', agent: 'codex' },
      runtimes: [{
        id: 'run-1', status: 'running', startedAt: new Date().toISOString(),
        activity: { state: 'running', source: 'host', hostStatus: 'unknown', message: '已启动', updatedAt: new Date().toISOString() },
      }],
    }],
  };
  await writeLedger(ledgerFile, ledger);

  const child = spawn(process.execPath, [bin, '--cwd', root, 'flow', 'wait', '--design', 'demo', '--interval-ms', '25', '--timeout-ms', '10000'], {
    env: { ...process.env, LM_SPEC_HOME: path.join(root, '.lm-spec-home') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const changedRun = setTimeout(async () => {
    ledger.revision++;
    ledger.tasks[0].runtimes[0].activity.hostStatus = 'running';
    ledger.tasks[0].runtimes[0].activity.updatedAt = new Date().toISOString();
    await writeLedger(ledgerFile, ledger);
  }, 5000);
  const exitCode = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  clearTimeout(changedRun);

  assert.equal(exitCode, 0, `${stdout}${stderr}`);
  const delta = JSON.parse(stdout);
  assert.equal(delta.reason, 'state_changed');
  assert.equal(delta.nextActionsChanged, false);
  assert.equal(Object.hasOwn(delta, 'nextActions'), false);
  assert.equal(delta.tasks[0].runId, 'run-1');
  assert.equal(delta.tasks[0].agentStatus, 'running');

  const full = spawnSync(process.execPath, [bin, '--cwd', root, 'flow', 'wait', '--design', 'demo', '--full', '--interval-ms', '25', '--timeout-ms', '0'], {
    encoding: 'utf8', env: { ...process.env, LM_SPEC_HOME: path.join(root, '.lm-spec-home') },
  });
  assert.equal(full.status, 0, `${full.stdout}${full.stderr}`);
  const snapshot = JSON.parse(full.stdout);
  assert.equal(snapshot.snapshot, 'full');
  assert.equal(Object.hasOwn(snapshot, 'nextActions'), true);
  assert.equal(snapshot.tasks[0].runId, 'run-1');
});

test('waitForFlowChange without a timeout keeps polling until a decision-relevant change', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-flow-wait-unbounded-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const ledgerFile = path.join(root, 'tasks.json');
  const ledger = {
    schemaVersion: 2, revision: 1, designId: 'demo', flow: 'standard',
    nodes: [{ id: 'implementation', type: 'agent', status: 'running' }],
    tasks: [{
      id: 'task-0001', nodeId: 'implementation', title: '实现功能', status: 'running',
      resultFile: 'results/task-0001.md', execution: { mode: 'subagent', agent: 'codex' },
      runtimes: [{ id: 'run-1', status: 'running', startedAt: new Date().toISOString() }],
    }],
  };
  await writeLedger(ledgerFile, ledger);
  const flow = { version: 2, name: 'standard', nodes: [{ id: 'implementation', name: '实现任务', type: 'agent', dependsOn: [], taskExecution: true }] };
  const completion = new Promise(resolve => setTimeout(async () => {
    ledger.revision++;
    ledger.tasks[0].status = 'completed';
    ledger.tasks[0].verdict = { status: 'succeeded', summary: '实现完成', reason: '' };
    ledger.tasks[0].runtimes[0].status = 'succeeded';
    await writeLedger(ledgerFile, ledger);
    resolve();
  }, 250));

  const [result] = await Promise.all([
    waitForFlowChange({ ledgerFile, flow, intervalMs: 25 }),
    completion,
  ]);

  assert.equal(result.reason, 'state_changed');
  assert.equal(result.ledger.tasks[0].status, 'completed');
});
