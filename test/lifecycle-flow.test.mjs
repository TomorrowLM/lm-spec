import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile, rm } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { submitWithRunId, rememberRunId } from './helpers/run-id.mjs';
import { refreshCache } from '../dist/project/config/cache.js';

const packageRoot = path.resolve('.');
const bin = path.resolve('bin/lm-spec.js');
function cli(root, ...args) {
  return cliWithEnv(root, {}, ...args);
}
function cliWithEnv(root, extraEnv, ...args) {
  args = submitWithRunId(root, args);
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], {
    encoding: 'utf8',
    env: { ...process.env, APPDATA: path.join(root, 'appdata'), LM_SPEC_HOME: path.join(root, '.lm-spec-home'), LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills'), ...extraEnv },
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

test('code-check supports host notification and no-notification ledger wait paths', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-code-check-wait-'));
  const flowFile = path.join(packageRoot, 'assets', 'flows', 'code-check-wait-smoke.yaml');
  t.after(async () => {
    await cleanupWorkspace(root);
    await rm(flowFile, { force: true });
  });
  await writeFile(flowFile, `version: 2
name: code-check-wait-smoke
title: Code check wait smoke
nodes:
  - id: review
    name: 代码审查
    type: code-check
    execution: { mode: subagent }
    lifecycle:
      routing:
        - when: { result.status: passed }
          then: { action: node.complete }
    instructions: 只读检查。
  - id: notified-review
    name: 已通知的代码审查
    type: code-check
    dependsOn: [review]
    execution: { mode: subagent }
    lifecycle:
      routing:
        - when: { result.status: passed }
          then: { action: node.complete }
    instructions: 只读检查。
`, 'utf8');
  const initialized = cli(root, 'init', '--flows', 'code-check-wait-smoke', '--default-flow', 'code-check-wait-smoke', '--docs-root', 'docs');
  assert.equal(initialized.status, 0, initialized.text);
  assert.equal(cli(root, 'task', 'start', 'demo', '--title', '代码审查等待').status, 0);
  const designId = (await readdir(path.join(root, 'docs', 'design')))[0];

  const started = cli(root, 'node', 'start', 'review');
  assert.equal(started.status, 0, started.text);
  const inFlight = cli(root, 'flow', 'wait', '--design', designId, '--interval-ms', '25', '--timeout-ms', '25', '--full');
  assert.equal(inFlight.status, 0, inFlight.text);
  assert.equal(inFlight.json.nodes.find(node => node.id === 'review')?.runId, started.json.runId);
  const stale = cli(root, 'node', 'report', 'review', '--run-id', 'stale-run', '--result-json', '{"status":"passed"}');
  assert.equal(stale.status, 1);
  assert.match(stale.text, /runId 与当前 code-check 执行不一致/);
  const waiter = spawn(process.execPath, [bin, '--cwd', root, 'flow', 'wait', '--design', designId, '--interval-ms', '25', '--timeout-ms', '3000'], {
    encoding: 'utf8',
    env: { ...process.env, APPDATA: path.join(root, 'appdata'), LM_SPEC_HOME: path.join(root, '.lm-spec-home') },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  waiter.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  waiter.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  await new Promise(resolve => setTimeout(resolve, 100));
  const report = cli(root, 'node', 'report', 'review', '--run-id', started.json.runId, '--result-json', '{"status":"passed","reason":"只读检查通过"}');
  assert.equal(report.status, 0, report.text);
  const exitCode = await new Promise((resolve, reject) => {
    waiter.once('error', reject);
    waiter.once('close', resolve);
  });
  assert.equal(exitCode, 0, `${stdout}${stderr}`);
  const observed = JSON.parse(stdout);
  assert.ok(['state_changed', 'actionable'].includes(observed.reason), `意外的等待结果：${observed.reason}`);
  assert.equal(observed.nodes[0].status, 'running');
  assert.equal(observed.nodes[0].report?.result?.status, 'passed', JSON.stringify(observed));
  const lateWait = cli(root, 'flow', 'wait', '--design', designId, '--timeout-ms', '100');
  assert.equal(lateWait.status, 0, lateWait.text);
  assert.equal(lateWait.json.reason, 'actionable', lateWait.text);
  assert.equal(lateWait.json.nodes[0].report.result.status, 'passed');

  const completed = cli(root, 'node', 'complete', 'review', '--run-id', started.json.runId);
  assert.equal(completed.status, 0, completed.text);
  assert.equal(completed.json.status, 'completed');

  // Simulate the notifying host returning the child result directly to the parent.
  const notifiedStart = cliWithEnv(root, { DSH_SHELL: '1', CODEX_THREAD_ID: '' }, 'node', 'start', 'notified-review');
  assert.equal(notifiedStart.status, 0, notifiedStart.text);
  assert.equal(notifiedStart.json.tool, 'subagent');
  assert.match(notifiedStart.json.arguments.prompt, /notified-review/);
  assert.match(notifiedStart.json.arguments.prompt, new RegExp(notifiedStart.json.runId));
  assert.match(notifiedStart.json.instructions, /node complete notified-review/);
  const notified = cli(root, 'node', 'complete', 'notified-review', '--run-id', notifiedStart.json.runId, '--result-json', '{"status":"passed","reason":"宿主已通知，主会话核对通过"}');
  assert.equal(notified.status, 0, notified.text);
  assert.equal(notified.json.status, 'completed');
});

test('subagent code-check handoff includes declared skills and MCP tools', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-code-check-resources-'));
  const flowFile = path.join(packageRoot, 'assets', 'flows', 'code-check-resources-smoke.yaml');
  t.after(async () => {
    await cleanupWorkspace(root);
    await rm(flowFile, { force: true });
  });
  await writeFile(flowFile, `version: 2
name: code-check-resources-smoke
title: Code check resources smoke
nodes:
  - id: review
    name: 代码审查
    type: code-check
    execution: { mode: subagent }
    resources:
      mode: all
      items:
        - { type: skill, name: review-skill }
        - { type: mcp, name: lm-swagger, tools: [get_swagger_mcp], instructions: 使用声明的接口查询工具。 }
    instructions: 只读检查。
`, 'utf8');
  const skillPath = path.join(root, 'shared-skills', 'review-skill', 'SKILL.md');
  await mkdir(path.dirname(skillPath), { recursive: true });
  await writeFile(skillPath, '# Review skill\nRead-only review checklist.\n', 'utf8');
  const initialized = cli(root, 'init', '--flows', 'code-check-resources-smoke', '--default-flow', 'code-check-resources-smoke', '--docs-root', 'docs');
  assert.equal(initialized.status, 0, initialized.text);
  await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nresources:\n  skills: [review-skill]\n  mcps: [lm-swagger]\n', 'utf8');
  await refreshCache(root);
  assert.equal(cli(root, 'task', 'start', 'demo', '--title', '代码审查资源交接').status, 0);

  const started = cliWithEnv(root, { DSH_SHELL: '1' }, 'node', 'start', 'review');
  assert.equal(started.status, 0, started.text);
  assert.equal(started.json.skills[0]?.name, 'review-skill');
  assert.match(started.json.skills[0]?.path ?? '', /review-skill[\\/]+SKILL\.md/i);
  assert.equal(started.json.mcps[0]?.server, 'lm-swagger');
  assert.deepEqual(started.json.mcps[0]?.tools, ['get_swagger_mcp']);
  assert.match(started.json.arguments.prompt, /Read .*review-skill[\\/]+SKILL\.md/i);
  assert.match(started.json.arguments.prompt, /lm-swagger.*get_swagger_mcp/);
});

test('failed code-check handoff preparation leaves the node ready for retry', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-code-check-prep-fail-'));
  const flowFile = path.join(packageRoot, 'assets', 'flows', 'code-check-prep-fail-smoke.yaml');
  t.after(async () => {
    await cleanupWorkspace(root);
    await rm(flowFile, { force: true });
  });
  await writeFile(flowFile, `version: 2
name: code-check-prep-fail-smoke
title: Code check preparation failure smoke
nodes:
  - id: review
    name: 代码审查
    type: code-check
    execution: { mode: subagent }
    resources: { mode: all, items: [{ type: skill, name: broken-skill }] }
    instructions: 只读检查。
`, 'utf8');
  const initialized = cli(root, 'init', '--flows', 'code-check-prep-fail-smoke', '--default-flow', 'code-check-prep-fail-smoke', '--docs-root', 'docs');
  assert.equal(initialized.status, 0, initialized.text);
  await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nresources:\n  skills: [broken-skill]\n  mcps: []\n', 'utf8');
  await refreshCache(root);
  const skillPath = path.join(root, 'shared-skills', 'broken-skill', 'SKILL.md');
  await mkdir(skillPath, { recursive: true });
  await writeFile(path.join(skillPath, 'not-a-file.txt'), 'invalid skill shape', 'utf8');
  assert.equal(cli(root, 'task', 'start', 'demo', '--title', '交接准备失败').status, 0);

  const failedStart = cli(root, 'node', 'start', 'review');
  assert.equal(failedStart.status, 1, failedStart.text);
  const status = cli(root, 'flow', 'wait', '--timeout-ms', '25', '--full');
  assert.equal(status.status, 0, status.text);
  assert.equal(status.json.nodes.find(node => node.id === 'review')?.status, 'ready');
});

test('subagent code-check cannot complete before node start and can be aborted after host session stops', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-code-check-abort-'));
  const flowFile = path.join(packageRoot, 'assets', 'flows', 'code-check-abort-smoke.yaml');
  t.after(async () => {
    await cleanupWorkspace(root);
    await rm(flowFile, { force: true });
  });
  await writeFile(flowFile, `version: 2
name: code-check-abort-smoke
title: Code check abort smoke
nodes:
  - id: review
    name: 代码审查
    type: code-check
    execution: { mode: subagent }
    instructions: 只读检查。
`, 'utf8');
  const initialized = cli(root, 'init', '--flows', 'code-check-abort-smoke', '--default-flow', 'code-check-abort-smoke', '--docs-root', 'docs');
  assert.equal(initialized.status, 0, initialized.text);
  assert.equal(cli(root, 'task', 'start', 'demo', '--title', '代码审查恢复').status, 0);

  const bypass = cli(root, 'node', 'complete', 'review');
  assert.equal(bypass.status, 1, bypass.text);
  assert.match(bypass.text, /必须先运行 node start/);

  const started = cli(root, 'node', 'start', 'review');
  assert.equal(started.status, 0, started.text);
  const missingStopAssertion = cli(root, 'node', 'abort', 'review', '--run-id', started.json.runId, '--reason', '宿主会话中断');
  assert.equal(missingStopAssertion.status, 1, missingStopAssertion.text);
  assert.match(missingStopAssertion.text, /--session-stopped/);
  const staleAbort = cli(root, 'node', 'abort', 'review', '--run-id', 'stale-run', '--reason', '宿主会话已结束', '--session-stopped');
  assert.equal(staleAbort.status, 1, staleAbort.text);
  assert.match(staleAbort.text, /runId 与当前 code-check 执行不一致/);
  const aborted = cli(root, 'node', 'abort', 'review', '--run-id', started.json.runId, '--reason', '宿主会话已结束', '--session-stopped');
  assert.equal(aborted.status, 0, aborted.text);
  assert.equal(aborted.json.status, 'blocked');
  const resumedSnapshot = cli(root, 'flow', 'wait', '--timeout-ms', '25', '--full');
  assert.equal(resumedSnapshot.status, 0, resumedSnapshot.text);
  assert.equal(resumedSnapshot.json.flowStatus, 'blocked');
  assert.match(resumedSnapshot.json.nextActions.join('\n'), /node input review/);
  const retried = cli(root, 'node', 'input', 'review', '--answers-json', '{}');
  assert.equal(retried.status, 0, retried.text);
  const restarted = cli(root, 'node', 'start', 'review');
  assert.equal(restarted.status, 0, restarted.text);
  assert.notEqual(restarted.json.runId, started.json.runId);
});

test('rejecting a human node terminates the flow without unlocking downstream nodes', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-human-reject-'));
  const flowFile = path.join(packageRoot, 'assets', 'flows', 'human-reject-smoke.yaml');
  t.after(async () => {
    await cleanupWorkspace(root);
    await rm(flowFile, { force: true });
  });
  await writeFile(flowFile, `version: 2
name: human-reject-smoke
title: Human reject smoke
nodes:
  - id: approval
    name: 需求确认
    type: human
    lifecycle:
      start:
        interactions:
          - { id: confirmed, type: confirm, label: 是否确认？, required: true }
  - id: implement
    name: 实现
    type: agent
    dependsOn: [approval]
    instructions: 实现。
`, 'utf8');
  const initialized = cli(root, 'init', '--flows', 'human-reject-smoke', '--default-flow', 'human-reject-smoke', '--docs-root', 'docs');
  assert.equal(initialized.status, 0, initialized.text);
  assert.equal(cli(root, 'task', 'start', 'demo', '--title', '拒绝流程').status, 0);
  assert.equal(cli(root, 'node', 'input', 'approval', '--answers-json', '{"confirmed":false}').status, 0);
  const status = cli(root, 'flow', 'wait', '--timeout-ms', '25', '--full');
  assert.equal(status.status, 0, status.text);
  assert.equal(status.json.flowStatus, 'rejected');
  assert.equal(status.json.nodes.find(node => node.id === 'approval')?.status, 'rejected');
  assert.equal(status.json.nodes.find(node => node.id === 'implement')?.status, 'pending');
  assert.deepEqual(status.json.nextActions, []);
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
