import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { spawn, spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { submitWithRunId, rememberRunId } from './helpers/run-id.mjs';

const bin = path.resolve('bin/lm-spec.js');

function cli(root, ...args) {
  args = submitWithRunId(root, args);
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8' });
  const text = `${result.stdout}${result.stderr}`;
  let json;
  try { json = JSON.parse(result.stdout); } catch { /* 文本输出 */ }
  rememberRunId(root, args, json);
  return { status: result.status, text, json };
}

function cliEnv(root, env, ...args) {
  args = submitWithRunId(root, args);
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  const text = `${result.stdout}${result.stderr}`;
  let json;
  try { json = JSON.parse(result.stdout); } catch { /* 文本输出 */ }
  rememberRunId(root, args, json);
  return { status: result.status, text, json };
}

function cliAsync(root, ...args) {
  args = submitWithRunId(root, args);
  return new Promise(resolve => {
    const child = spawn(process.execPath, [bin, '--cwd', root, ...args], { env: process.env });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    child.once('error', error => resolve({ status: 1, text: error.message }));
    child.once('close', status => {
      let json;
      try { json = JSON.parse(stdout); } catch { /* 文本输出 */ }
      rememberRunId(root, args, json);
      resolve({ status, text: `${stdout}${stderr}`, json });
    });
  });
}

async function workspace() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cli-'));
  await mkdir(path.join(root, '.spec'), { recursive: true });
  await writeFile(path.join(root, '.spec', 'config.yaml'), [
    'version: 1', 'flows:', '  enabled: [standard]', '  default: standard',
    'output:', '  root: docs', '  features:', '    dir: features', '  changes:', '    dir: design',
    'agents:', '  default: copilot', '',
  ].join('\n'));
  await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\n');
  // 这些用例验证任务账本/派发机制，与内置流程的阶段职责分离。
  // 使用专用 fixture 将 discovery 标为拆分节点，避免把内置流程语义当成被测对象。
  await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
  await writeFile(path.join(root, '.spec', 'flows', 'standard.yaml'), [
    'version: 2', 'name: standard', 'nodes:',
    '  - id: discovery', '    name: 需求与现状调研', '    type: agent', '    lifecycle: { routing: [{ id: discovery-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }',
    '    outputs:', '      - { template: standard/requirements, file: "{output.root}/{output.design.dir}/{output.design.folder}/{output.design.entry}" }',
    '  - id: discovery-approval', '    name: 需求确认', '    type: human', '    dependsOn: [discovery]', '    lifecycle: { start: { interactions: [{ id: confirmed, type: confirm, label: 需求确认, required: true }] } }',
    '  - id: design-and-plan', '    name: 技术方案与实施计划', '    type: agent', '    lifecycle: { routing: [{ id: design-plan-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }', '    dependsOn: [discovery-approval]',
    '  - id: plan-approval', '    name: 方案确认', '    type: human', '    dependsOn: [design-and-plan]', '    lifecycle: { start: { interactions: [{ id: confirmed, type: confirm, label: 方案确认, required: true }] } }',
    '  - id: implementation', '    name: 实现任务', '    type: agent', '    lifecycle: { routing: [{ id: implementation-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }', '    dependsOn: [plan-approval]', '',
  ].join('\n'));
  return root;
}

async function changeId(root) {
  return (await readdir(path.join(root, 'docs', 'design')))[0];
}

async function fakeCodeCommand(root) {
  const windows = process.platform === 'win32';
  const command = path.join(root, windows ? 'fake-code.cmd' : 'fake-code');
  const script = windows
    ? '@echo off\r\ncd > "%LM_SPEC_TEST_CWD_FILE%"\r\n> "%LM_SPEC_TEST_ARGS_FILE%" echo %*\r\nexit /b 0\r\n'
    : '#!/bin/sh\npwd > "$LM_SPEC_TEST_CWD_FILE"\nprintf \'%s\\n\' "$@" > "$LM_SPEC_TEST_ARGS_FILE"\n';
  await writeFile(command, script, 'utf8');
  if (!windows) await chmod(command, 0o755);
  return command;
}

async function fakeVsCodeCliCommand(root) {
  const command = path.join(root, 'code.cmd');
  const executable = path.join(root, 'node.exe');
  const cli = path.join(root, 'resources', 'app', 'out', 'cli.js');
  await copyFile(process.execPath, executable);
  await mkdir(path.dirname(cli), { recursive: true });
  await writeFile(cli, [
    "import { writeFileSync } from 'node:fs';",
    "writeFileSync(process.env.LM_SPEC_TEST_ARGS_FILE, process.argv.slice(2).join(' '), 'utf8');",
  ].join('\n'));
  await writeFile(command, '@echo off\r\n"%~dp0node.exe" "%~dp0resources\\app\\out\\cli.js" %*\r\n', 'utf8');
  return command;
}

test('节点输入卡黑盒：自动取唯一节点、合并提交答案，并按需返回完整答案或刷新后的卡片', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 1', 'flows:', '  enabled: [standard, prompt-smoke]', '  default: prompt-smoke',
      'output:', '  root: docs', '  features:', '    dir: features', '  changes:', '    dir: design', '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'flows', 'prompt-smoke.yaml'), [
      'version: 2', 'name: prompt-smoke', 'nodes:',
      '  - id: ask', '    name: 输入主题', '    type: agent', '    instructions: 记录用户选择的主题。',
      '    lifecycle:', '      start:', '        interactions:', '          - { id: topic, type: text, label: 主题, required: true }',
      '  - id: finish-a', '    name: 后续 A', '    type: agent', '    dependsOn: [ask]',
      '  - id: finish-b', '    name: 后续 B', '    type: agent', '    dependsOn: [ask]', '',
    ].join('\n'));
    const started = cli(root, 'task', 'start', 'prompt-smoke', '--title', '节点卡黑盒', '--flow', 'prompt-smoke');
    assert.equal(started.status, 0, started.text);
    const id = await changeId(root);

    const initial = cli(root, 'node', 'prompt', '--next', '--design', id);
    assert.equal(initial.status, 0, initial.text);
    assert.match(initial.text, /输入主题 \(ask\)/);
    assert.match(initial.text, /"id":"topic","type":"text","label":"主题"/);

    const saved = cli(root, 'node', 'input', 'ask', '--answers-json', '{"topic":"订单导出"}', '--prompt', '--design', id);
    assert.equal(saved.status, 0, saved.text);
    assert.deepEqual(saved.json.answerKeys, ['topic']);
    assert.equal(saved.json.promptNode, 'ask');
    assert.match(saved.json.prompt, /本轮输入已保存/);
    assert.equal(Object.hasOwn(saved.json, 'answers'), false, '默认不回显完整答案正文');

    const full = cli(root, 'node', 'input', 'ask', '--answers-json', '{"topic":"订单导出"}', '--full', '--design', id);
    assert.equal(full.status, 0, full.text);
    assert.equal(full.json.answers.topic, '订单导出');

    const completed = cli(root, 'node', 'complete', 'ask', '--design', id);
    assert.equal(completed.status, 0, completed.text);
    const ambiguous = cli(root, 'node', 'prompt', '--next', '--design', id);
    assert.equal(ambiguous.status, 1);
    assert.match(ambiguous.text, /多个可处理节点.*finish-a.*finish-b/);
    assert.equal(cli(root, 'node', 'prompt', 'finish-a', '--design', id).status, 0);
  } finally { await rmAll(root); }
});

test('门控阻止跳过前置：未调研不能建下游任务，也不能提前确认', async () => {
  const root = await workspace();
  try {
    assert.equal(cli(root, 'task', 'start', 'demo', '--title', '示例').status, 0);
    const id = await changeId(root);
    const blocked = cli(root, 'task', 'add', 'design-and-plan', '--title', '方案', '--change', id);
    assert.equal(blocked.status, 1);
    assert.match(blocked.text, /前置未满足/);
    const early = cli(root, 'task', 'confirm', 'discovery-approval', '--note', '想跳过', '--change', id);
    assert.equal(early.status, 1);
    assert.match(early.text, /尚未进入待确认状态/);
    assert.equal(cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id).status, 0);
  } finally { await rmAll(root); }
});

test('task reset CLI 只重置指定任务并保留运行记录与审查任务', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'reset-demo', '--title', '状态重置');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '保留任务', '--id', 'task-0001', '--design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '待重置任务', '--id', 'task-0002', '--design', id);

    const reset = cli(root, 'task', 'reset', 'task-0002', '--design', id, '--note', '用户请求初始化状态');
    assert.equal(reset.status, 0, reset.text);
    assert.deepEqual(reset.json.reset.map(item => [item.id, item.from, item.to]), [['task-0002', 'pending', 'pending']]);
    assert.match(reset.json.warning, /不会停止宿主/);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.deepEqual(ledger.tasks.map(task => task.status), ['pending', 'pending']);
    assert.equal(ledger.tasks[1].resetHistory.at(-1).note, '用户请求初始化状态');
  } finally { await rmAll(root); }
});

test('task configure CLI 将 pending 任务设为互不重叠的子代理并行组', async () => {
  const root = await workspace();
  const scopes = await Promise.all(['a', 'b', 'c'].map(async name => {
    const target = await mkdtemp(path.join(os.tmpdir(), `lm-spec-scope-${name}-`));
    return target;
  }));
  try {
    cli(root, 'task', 'start', 'configure-demo', '--title', '执行配置');
    const id = await changeId(root);
    for (let index = 0; index < 3; index++) cli(root, 'task', 'add', 'discovery', '--title', `task-${index + 2}`, '--id', `task-000${index + 2}`, '--design', id);
    const encodedScopes = scopes.map((scope, index) => `task-000${index + 2}=${scope}`).join(';');
    const configured = cli(root, 'task', 'configure', '--task-scopes', encodedScopes, '--mode', 'subagent', '--parallel', '--note', '用户要求子代理并行', '--design', id);
    assert.equal(configured.status, 0, configured.text);
    assert.deepEqual(configured.json.tasks.map(task => [task.id, task.status, task.execution.mode, task.execution.parallel]), [
      ['task-0002', 'pending', 'subagent', true], ['task-0003', 'pending', 'subagent', true], ['task-0004', 'pending', 'subagent', true],
    ]);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.deepEqual(ledger.tasks.map(task => task.status), ['pending', 'pending', 'pending']);
    assert.deepEqual(ledger.tasks.map(task => task.writeScope), scopes.map(scope => [scope]));
    assert.ok(ledger.tasks.every(task => task.executionHistory.at(-1).note === '用户要求子代理并行'));
  } finally {
    await rmAll(root);
    await Promise.all(scopes.map(scope => rm(scope, { recursive: true, force: true })));
  }
});

test('确认理由写入账本，缺失时 L05 提示无法回溯', async () => {
  const root = await workspace();
  try {
    assert.equal(cli(root, 'task', 'start', 'demo', '--title', '示例').status, 0);
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研\n范围已确认\n');
    await writeFile(path.join(root, ref, 'index.md'), '# 需求\n已有内容\n');
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '范围已确认', '--change', id).status, 0);
    assert.equal(cli(root, 'task', 'review', 'task-0001', '--pass', '--note', '与结果一致', '--change', id).status, 0);

    const confirmed = cli(root, 'task', 'confirm', 'discovery-approval', '--note', '范围与验收已确认，排除批量导出', '--change', id);
    assert.equal(confirmed.status, 0, confirmed.text);
    const ledger = JSON.parse(await readFile(path.join(root, ref, 'tasks.json'), 'utf8'));
    const approval = ledger.nodes.find(node => node.id === 'discovery-approval');
    assert.equal(approval.status, 'confirmed');
    // 理由必须落账，否则事后无法回溯放行依据。
    assert.equal(approval.decisionNote, '范围与验收已确认，排除批量导出');
    assert.match(approval.decidedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(approval.decidedBy, 'main');

    delete approval.decisionNote;
    await writeFile(path.join(root, ref, 'tasks.json'), `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
    const checked = cli(root, 'task', 'check', '--change', id);
    assert.equal(checked.status, 1);
    assert.ok(checked.json.findings.some(finding => finding.code === 'L05' && /没有留确认理由/.test(finding.message)), checked.text);
  } finally { await rmAll(root); }
});

test('sources 声明的必填记录字段缺失时 L12 报告，补齐后不再报告', async () => {
  const root = await workspace();
  try {
    // 用项目同名覆盖给 discovery 节点加上 sources 声明，验证门禁真的读取记录字段。
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'flows', 'standard.yaml'), [
      'version: 2', 'name: standard', 'nodes:',
      '  - id: discovery', '    name: 需求与现状调研', '    type: agent', '    lifecycle: { routing: [{ id: discovery-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }', '    dependsOn: []',
      '    sources:', '      - { kind: api, required: true, record: [tool, source, result] }',
      '  - id: discovery-approval', '    name: 需求确认', '    type: human', '    dependsOn: [discovery]', '    lifecycle: { start: { interactions: [{ id: confirmed, type: confirm, label: 需求确认, required: true }] } }', '',
    ].join('\n'));
    assert.equal(cli(root, 'task', 'start', 'api', '--title', '接口调研').status, 0);
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '接口来源', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研\n调用了接口\n');
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '完成', '--change', id).status, 0);
    assert.equal(cli(root, 'task', 'review', 'task-0001', '--pass', '--note', '通过', '--change', id).status, 0);

    const before = cli(root, 'task', 'check', '--change', id);
    assert.ok(before.json.findings.some(f => f.code === 'L12' && /缺少记录字段：tool、source、result/.test(f.message)), before.text);

    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研\n- tool: get_swagger\n- source: Apifox\n- result: 3 个接口\n');
    const after = cli(root, 'task', 'check', '--change', id);
    assert.ok(!after.json.findings.some(f => f.code === 'L12'), after.text);
  } finally { await rmAll(root); }
});

test('自报成功但产出缺失时阻塞，补齐后可恢复并完成审查', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    const empty = cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '做完了', '--change', id);
    assert.equal(empty.status, 1);
    assert.match(empty.text, /结果文件缺失|结果为空/);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研\n范围已确认\n');
    const resumed = cli(root, 'task', 'resume', 'task-0001', '--note', '已补写结果文件', '--change', id);
    assert.equal(resumed.status, 0, resumed.text);
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '范围已确认', '--change', id).status, 0);
    const review = cli(root, 'task', 'review', 'task-0001', '--pass', '--note', '与结果文件一致', '--change', id);
    assert.equal(review.status, 0, review.text);
    const status = cli(root, 'task', 'status', '--change', id);
    assert.match(status.text, /需求确认\s+waiting/);
  } finally { await rmAll(root); }
});

test('子 Agent 不能自签 reviewed，返工追加到原任务文档并保留 task ID', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研 v1\n');
    cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '产出 v1', '--change', id);
    const selfSigned = cli(root, 'task', 'review', 'task-0001', '--pass', '--note', '子 Agent 自审', '--actor', 'child', '--change', id);
    assert.equal(selfSigned.status, 1);
    assert.match(selfSigned.text, /只有主 Agent/);
    const taskFile = path.join(root, ref, 'tasks', 'task-0001.md');
    const beforeRework = await readFile(taskFile, 'utf8');
    const rework = cli(root, 'task', 'review', 'task-0001', '--rework', '--note', '缺少验收标准', '--change', id);
    assert.equal(rework.status, 0, rework.text);
    assert.equal(rework.json.taskFile, `docs/design/${id}/tasks/task-0001.md`);
    assert.equal(rework.json.reworkId, 'rework-1');
    assert.equal(rework.json.reworkFile, undefined);
    const afterRework = await readFile(taskFile, 'utf8');
    assert.ok(afterRework.startsWith(beforeRework));
    assert.match(afterRework, /### R1 \(rework-1\)/);
    assert.match(afterRework, /缺少验收标准/);
    await assert.rejects(readdir(path.join(root, ref, 'reworks')), { code: 'ENOENT' });
    const applied = cli(root, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(applied.status, 0, applied.text);
    assert.equal(applied.json.resultFile, `docs/design/${id}/results/task-0001.md`);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研 v2\n含验收标准\n');
    cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '产出 v2', '--change', id);
    const ledger = JSON.parse(await readFile(path.join(root, ref, 'tasks.json'), 'utf8'));
    const task = ledger.tasks.find(item => item.id === 'task-0001');
    assert.equal(task.attempt, undefined);
    assert.equal(task.reworkCount, undefined);
    assert.equal(task.reworks.length, 1);
    assert.equal(task.runtimes[0].agent, undefined);
    assert.equal(task.runtimes[1].agent, undefined);
    assert.equal(task.iterations, undefined);
    assert.equal(task.runtimes.length, 2);
    assert.deepEqual(task.reworks[0], { id: 'rework-1', status: 'completed' });
  } finally { await rmAll(root); }
});

test('Copilot 会话未记录工作区时阻塞且不生成新运行记录', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    await writeFile(path.join(root, ref, 'index.md'), '# 调研结论\n范围已确认\n');

    const ledgerPath = path.join(root, ref, 'tasks.json');
    const before = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(before.tasks[0].runtimes.length, 1);
    // Copilot 允许通过检查点轮询而不记录 chat ID，但恢复仍必须有可核验的工作区。
    before.tasks[0].execution = { mode: 'subagent', agent: 'copilot' };
    before.tasks[0].runtimes[0].sessionRef = { kind: 'copilot-chat' };
    await writeFile(ledgerPath, `${JSON.stringify(before, null, 2)}\n`, 'utf8');
    const staged = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补充权限拒绝处理', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(staged.status, 0, staged.text);
    assert.equal(cli(root, 'task', 'request', 'apply', staged.json.id, '--change', id).status, 0);
    const rework = cli(root, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(rework.status, 1, rework.text);
    assert.match(rework.text, /没有记录工作区/);
    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].status, 'rework_requested');
    assert.equal(after.tasks[0].runtimes.length, 1);
    assert.equal(after.tasks[0].reworks[0].status, 'requested');
  } finally { await rmAll(root); }
});

test('返工文档已有请求标记但账本未提交时，apply 会恢复账本返工状态', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'request-recovery', '--title', '返工请求恢复');
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    assert.equal(cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id).status, 0);
    await writeFile(path.join(root, ref, 'index.md'), '# 需求\n范围已确认\n');

    const staged = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补充失败状态处理', '--change', id);
    assert.equal(staged.status, 0, staged.text);
    const taskFile = path.join(root, ref, 'tasks', 'task-0001.md');
    const original = await readFile(taskFile, 'utf8');
    await writeFile(taskFile, `${original}\n## 返工记录\n\n### R1 (rework-1)\n\n- 来源请求：${staged.json.id}\n- 用户要求：补充失败状态处理\n`);

    const applied = cli(root, 'task', 'request', 'apply', staged.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);
    const ledger = JSON.parse(await readFile(path.join(root, ref, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].status, 'rework_requested');
    assert.equal(ledger.tasks[0].reworks.at(-1).requestId, staged.json.id);
    assert.equal(cli(root, 'task', 'request', 'list', '--change', id).json.pendingRequests.length, 0);
  } finally { await rmAll(root); }
});

test('用户返工请求不能挂到目标 task 所属节点之外', async () => {
  const root = await workspace();
  try {
    const flowFile = path.join(root, '.spec', 'flows', 'standard.yaml');
    await writeFile(flowFile, [
      'version: 2', 'name: standard', 'nodes:',
      '  - id: discovery', '    type: agent', '    lifecycle: { routing: [{ id: discovery-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }',
      '  - id: implementation', '    type: agent', '    lifecycle: { routing: [{ id: implementation-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }', '',
    ].join('\n'));
    cli(root, 'task', 'start', 'wrong-rework-node', '--title', '返工节点校验');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    assert.equal(cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id).status, 0);
    await writeFile(path.join(root, 'docs', 'design', id, 'index.md'), '# 需求\n范围已确认\n');

    const request = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001', '--node', 'implementation',
      '--content', '补充失败状态处理', '--change', id);
    assert.equal(request.status, 1, request.text);
    assert.match(request.text, /目标 task.*节点|返工.*归属节点/);
    assert.equal(cli(root, 'task', 'request', 'list', '--change', id).json.pendingRequests.length, 0);
  } finally { await rmAll(root); }
});

test('执行器缺失或无效时派发前拒绝，账本不生成运行记录', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--agent', 'nope', '--change', id);
    assert.equal(dispatched.status, 1);
    assert.match(dispatched.text, /Agent 适配器.*nope.*copilot.*dsh.*codex/);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].status, 'pending');
    assert.equal(ledger.tasks[0].dispatch, undefined);
    assert.deepEqual(ledger.tasks[0].runtimes, []);
  } finally { await rmAll(root); }
});

test('外部返工达到 maxAttempts 时先阻止，不会启动 DSH 进程', async () => {
  const root = await workspace();
  try {
    const flowFile = path.join(root, '.spec', 'flows', 'standard.yaml');
    const flowText = await readFile(flowFile, 'utf8');
    await writeFile(flowFile, flowText.replace('    type: agent\n    lifecycle: { routing: [{ id: discovery-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }', '    type: agent\n    lifecycle: { routing: [{ id: discovery-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }\n    maxAttempts: 1'));
    cli(root, 'task', 'start', 'rework-cap', '--title', '返工上限');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    const designRoot = path.join(root, 'docs', 'design', id);
    await writeFile(path.join(designRoot, 'results', 'task-0001.md'), '# 调研结果\n');
    await writeFile(path.join(designRoot, 'index.md'), '# 需求\n范围已确认\n');
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '初次完成', '--change', id).status, 0);
    assert.equal(cli(root, 'task', 'review', 'task-0001', '--rework', '--note', '需要修正', '--change', id).status, 0);

    const ledgerPath = path.join(designRoot, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'dsh-headless', sessionId: 'session-existing', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    const command = path.join(root, process.platform === 'win32' ? 'fake-dsh.cmd' : 'fake-dsh');
    const marker = path.join(root, 'dsh-was-launched.txt');
    const script = process.platform === 'win32'
      ? '@echo off\r\necho invoked > "%LM_SPEC_DSH_TEST_MARKER%"\r\nexit /b 0\r\n'
      : '#!/bin/sh\nprintf invoked > "$LM_SPEC_DSH_TEST_MARKER"\nexit 0\n';
    await writeFile(command, script, 'utf8');
    if (process.platform !== 'win32') await chmod(command, 0o755);

    const result = cliEnv(root, { CODEX_THREAD_ID: '', LM_SPEC_DSH_CLI: command, LM_SPEC_DSH_TEST_MARKER: marker }, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(result.status, 1, result.text);
    assert.match(result.text, /最大迭代次数|最大返工次数/);
    await assert.rejects(readFile(marker, 'utf8'), { code: 'ENOENT' });
    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].status, 'blocked');
    assert.equal(after.tasks[0].runtimes.length, 1);
  } finally { await rmAll(root); }
});

test('子代理请求返工后，DSH headless 在检查点暂停并核验原 session 续接', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'rework-handshake', '--title', '续接握手');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const designRoot = path.join(root, 'docs', 'design', id);
    await writeFile(path.join(designRoot, 'index.md'), '# 需求\n范围已确认\n');

    const ledgerPath = path.join(designRoot, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'dsh' };
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'dsh-headless', sessionId: 'session-existing', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    const staged = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补充结果处理', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(staged.status, 0, staged.text);
    const applied = cli(root, 'task', 'request', 'apply', staged.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);
    const checkpoint = cli(root, 'task', 'checkpoint', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(checkpoint.status, 0, checkpoint.text);
    assert.equal(checkpoint.json.action, 'pause_for_rework');

    const promptFile = path.join(root, 'dsh-resume-prompt.txt');
    // 通过 stdin 原样保存简报，避免 cmd 将其中的符号解释为命令。
    const script = path.join(root, 'fake-dsh.cjs');
    await writeFile(script, [
      "const fs = require('node:fs');",
      "let input = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', chunk => { input += chunk; });",
      "process.stdin.on('end', () => {",
      "  fs.writeFileSync(process.env.LM_SPEC_DSH_TEST_PROMPT_FILE, input);",
      "  process.stdout.write(JSON.stringify({ type: 'session', sessionId: 'session-existing', cwd: process.cwd() }) + '\\n');",
      "});",
    ].join('\n'), 'utf8');
    const command = path.join(root, process.platform === 'win32' ? 'fake-dsh.cmd' : 'fake-dsh');
    const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(command, process.platform === 'win32'
      ? '@"' + process.execPath + '" "%~dp0fake-dsh.cjs"\r\n'
      : '#!/bin/sh\nexec ' + quote(process.execPath) + ' ' + quote(script) + '\n', 'utf8');
    if (process.platform !== 'win32') await chmod(command, 0o755);

    const result = cliEnv(root, {
      CODEX_THREAD_ID: '',
      LM_SPEC_DSH_CLI: command,
      LM_SPEC_DSH_TEST_PROMPT_FILE: promptFile,
    }, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(result.status, 0, result.text);
    const prompt = await readFile(promptFile, 'utf8');
    assert.match(prompt, /本次运行 ID 是 run-/);
    const runId = result.json.runId;
    assert.ok(runId);
    assert.ok(prompt.includes(`lm-spec --cwd "${root}" task submit task-0001 --design ${id} --run-id ${runId}`));
    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].runtimes.at(-1).id, runId);
    assert.equal(after.tasks[0].runtimes.at(-1).sessionRef.sessionId, 'session-existing');
    assert.equal(after.tasks[0].runtimes.at(-1).sessionRef.workspaceRoot, root);
    assert.equal(after.tasks[0].runtimes.at(-1).status, 'running');
  } finally { await rmAll(root); }
});

test('子代理提出用户返工且会话已核实停止后，以原 task ID 建新 runtime 并交接新子代理', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'rework-stopped-child', '--title', '停止会话返工');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const request = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补上遗漏验收', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(request.status, 0, request.text);
    const designRoot = path.join(root, 'docs', 'design', id);
    await writeFile(path.join(designRoot, 'results', 'task-0001.md'), '# 调研结果\n');
    await writeFile(path.join(designRoot, 'index.md'), '# 需求\n范围已确认\n');
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '初次完成', '--change', id).status, 0);
    const applied = cli(root, 'task', 'request', 'apply', request.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);

    const ledgerPath = path.join(designRoot, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'dsh', parallel: false };
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'dsh-subagent', sessionId: 'child-session-stopped', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    const result = cli(root, 'task', 'rework', 'task-0001', '--session-stopped', '--change', id);
    assert.equal(result.status, 0, result.text);
    assert.equal(result.json.taskId, 'task-0001');
    assert.equal(result.json.reworkId, 'rework-1');
    assert.equal(result.json.tool, 'subagent');
    assert.match(result.json.arguments.prompt, /任务 task-0001/);
    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks.length, 1);
    assert.equal(after.tasks[0].runtimes.length, 2);
    assert.notEqual(after.tasks[0].runtimes[1].id, after.tasks[0].runtimes[0].id);
    assert.equal(after.tasks[0].runtimes[1].reworkId, 'rework-1');
    assert.equal(after.tasks[0].status, 'running');
    assert.equal(after.tasks[0].runtimes[1].status, 'starting');
    const acknowledged = cli(root, 'task', 'progress', 'task-0001', '--design', id,
      '--run-id', result.json.runId, '--source', 'host', '--session-id', result.json.arguments.name,
      '--host-status', 'running', '--message', 'DSH 新返工子代理已启动');
    assert.equal(acknowledged.status, 0, acknowledged.text);
    const running = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(running.tasks[0].runtimes[1].status, 'running');
    assert.equal(running.tasks[0].runtimes[1].sessionRef.kind, 'dsh-subagent');
  } finally { await rmAll(root); }
});

test('DSH 原生子代理通过消息到达返工检查点，并确认新 runId 后继续同一任务', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'dsh-live-child-rework', '--title', 'DSH 子代理返工通知');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', 'DSH 原生子任务', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);

    const ledgerPath = path.join(root, 'docs', 'design', id, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    const childName = 'lm-spec-task-0001-run1';
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'dsh', parallel: false };
    ledger.tasks[0].runtimes[0].agent = 'dsh';
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'dsh-subagent', sessionId: childName, workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    const request = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补充权限为空时的行为', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(request.status, 0, request.text);
    const applied = cli(root, 'task', 'request', 'apply', request.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);
    assert.equal(applied.json.hostAction.tool, 'send_message');
    assert.equal(applied.json.hostAction.arguments.agent, childName);
    assert.match(applied.json.hostAction.arguments.message, /task checkpoint task-0001/);

    const checkpoint = cli(root, 'task', 'checkpoint', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(checkpoint.status, 0, checkpoint.text);
    assert.equal(checkpoint.json.action, 'pause_for_rework');
    const handedOff = cli(root, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(handedOff.status, 0, handedOff.text);
    assert.equal(handedOff.json.tool, 'send_message');
    assert.equal(handedOff.json.arguments.agent, childName);
    assert.match(handedOff.json.arguments.message, new RegExp(handedOff.json.runId));
    assert.match(handedOff.json.arguments.message, /先读取完整任务文件/);

    let after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].runtimes.at(-1).status, 'starting');
    assert.equal(after.tasks[0].runtimes.at(-1).sessionRef.sessionId, childName);
    const acknowledged = cli(root, 'task', 'progress', 'task-0001', '--design', id, '--run-id', handedOff.json.runId,
      '--source', 'agent', '--session-id', childName, '--message', '收到返工，已读取任务文件并开始执行');
    assert.equal(acknowledged.status, 0, acknowledged.text);
    after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].runtimes.at(-1).status, 'running');
    assert.equal(after.tasks[0].runtimes.at(-1).sessionRef.kind, 'dsh-subagent');
    assert.equal(after.tasks[0].runtimes.at(-1).sessionRef.sessionId, childName);
    assert.equal(after.tasks[0].runtimes.at(-1).sessionRef.workspaceRoot, root);
    assert.equal(after.tasks[0].status, 'running');
  } finally { await rmAll(root); }
});

test('Copilot 子代理通过 checkpoint 轮询收到返工并接手新 runId', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'copilot-stopped-rework', '--title', 'Copilot 子会话返工');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', 'Copilot 子任务', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);

    const ledgerPath = path.join(root, 'docs', 'design', id, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'copilot', parallel: false };
    ledger.tasks[0].runtimes[0].agent = 'copilot';
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'copilot-chat', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    const request = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补充 Copilot 子任务遗漏的权限分支', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(request.status, 0, request.text);
    const applied = cli(root, 'task', 'request', 'apply', request.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);
    assert.equal(applied.json.notification.mode, 'checkpoint-polling');
    assert.equal(Object.hasOwn(applied.json, 'hostAction'), false);

    const checkpoint = cli(root, 'task', 'checkpoint', 'task-0001', '--run-id', dispatched.json.runId, '--wait-for-rework', '--timeout-ms', '0', '--change', id);
    assert.equal(checkpoint.status, 1, checkpoint.text);
    assert.equal(checkpoint.json.action, 'wait_timeout');
    const handedOff = cli(root, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(handedOff.status, 0, handedOff.text);
    assert.equal(handedOff.json.notification.mode, 'checkpoint-polling');
    assert.equal(Object.hasOwn(handedOff.json, 'hostAction'), false);
    assert.ok(handedOff.json.runId);
    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks.length, 1);
    assert.equal(after.tasks[0].runtimes.length, 2);
    assert.equal(after.tasks[0].runtimes[1].agent, 'copilot');
    assert.equal(after.tasks[0].runtimes[1].status, 'starting');
    assert.equal(after.tasks[0].runtimes[1].sessionRef.kind, 'copilot-chat');
    assert.equal(after.tasks[0].runtimes[1].sessionRef.sessionId, undefined);
    const resumed = cli(root, 'task', 'checkpoint', 'task-0001', '--run-id', dispatched.json.runId,
      '--wait-for-rework', '--timeout-ms', '5000', '--change', id);
    assert.equal(resumed.status, 0, resumed.text);
    assert.equal(resumed.json.action, 'resume_rework');
    assert.equal(resumed.json.runId, handedOff.json.runId);
    const confirmed = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(confirmed.tasks[0].runtimes.at(-1).status, 'running');
    assert.equal(confirmed.tasks[0].runtimes.at(-1).sessionRef.kind, 'copilot-chat');
    assert.equal(confirmed.tasks[0].runtimes.at(-1).sessionRef.workspaceRoot, root);
  } finally { await rmAll(root); }
});

test('Copilot checkpoint 从等待返工登记到接手新 runId 并完成审查', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'copilot-wait-before-rework', '--title', '等待主会话登记返工');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', 'Copilot 子任务', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);

    const ledgerPath = path.join(root, 'docs', 'design', id, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'copilot', parallel: false };
    ledger.tasks[0].runtimes[0].agent = 'copilot';
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'copilot-chat', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    let settled = false;
    const checkpoint = cliAsync(root, 'task', 'checkpoint', 'task-0001', '--design', id,
      '--run-id', dispatched.json.runId, '--wait-for-rework', '--timeout-ms', '5000')
      .then(result => { settled = true; return result; });
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.equal(settled, false, '没有返工时 wait-for-rework 仍应等待，而非返回 continue');

    const request = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '修复 checkpoint 等待返工登记期间遗漏的权限分支', '--source-task', 'task-0001',
      '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(request.status, 0, request.text);
    const applied = cli(root, 'task', 'request', 'apply', request.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);

    const pauseWait = cliAsync(root, 'flow', 'wait', '--design', id, '--interval-ms', '25', '--timeout-ms', '5000');
    const observedPause = await pauseWait;
    assert.equal(observedPause.status, 0, observedPause.text);
    assert.equal(observedPause.json.tasks[0].runtimeStatus, 'paused_for_rework');
    const handedOff = cli(root, 'task', 'rework', 'task-0001', '--design', id);
    assert.equal(handedOff.status, 0, handedOff.text);
    const resumed = await checkpoint;
    assert.equal(resumed.status, 0, resumed.text);
    assert.equal(resumed.json.action, 'resume_rework');
    assert.equal(resumed.json.runId, handedOff.json.runId);
    assert.equal(resumed.json.reworkId, applied.json.reworkId);

    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    const resultFile = path.resolve(root, after.tasks[0].resultFile);
    await mkdir(path.dirname(resultFile), { recursive: true });
    await writeFile(resultFile, '# 权限分支返工结果\n已补充遗漏的权限分支。\n', 'utf8');
    const submitted = cli(root, 'task', 'submit', 'task-0001', '--design', id, '--run-id', resumed.json.runId,
      '--status', 'succeeded', '--summary', 'Copilot checkpoint 接手返工后提交');
    assert.equal(submitted.status, 0, submitted.text);
    const reviewed = cli(root, 'task', 'review', 'task-0001', '--design', id, '--pass', '--note', '返工闭环通过');
    assert.equal(reviewed.status, 0, reviewed.text);
    const finished = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(finished.tasks[0].status, 'reviewed');
    assert.equal(finished.tasks[0].runtimes.at(-1).status, 'succeeded');
  } finally { await rmAll(root); }
});

test('Copilot 无消息 API 时 checkpoint 暂停、flow wait 观察并从账本接手新 runId', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'copilot-polling-rework', '--title', 'Copilot 轮询返工');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', 'Copilot 子任务', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const ledgerPath = path.join(root, 'docs', 'design', id, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'copilot', parallel: false };
    ledger.tasks[0].runtimes[0].agent = 'copilot';
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'copilot-chat', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    const request = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补充轮询返工遗漏的权限分支', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(request.status, 0, request.text);
    const applied = cli(root, 'task', 'request', 'apply', request.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);
    assert.equal(applied.json.notification.mode, 'checkpoint-polling');
    assert.equal(Object.hasOwn(applied.json, 'hostAction'), false);

    const parentWait = cliAsync(root, 'flow', 'wait', '--design', id, '--interval-ms', '25', '--timeout-ms', '5000');
    await new Promise(resolve => setTimeout(resolve, 300));
    const childCheckpoint = cliAsync(root, 'task', 'checkpoint', 'task-0001', '--design', id,
      '--run-id', dispatched.json.runId, '--wait-for-rework', '--timeout-ms', '0');
    const observedPause = await parentWait;
    assert.equal(observedPause.status, 0, observedPause.text);
    assert.equal(observedPause.json.reason, 'state_changed', observedPause.text);
    assert.equal(observedPause.json.tasks[0].runtimeStatus, 'paused_for_rework');
    const timedOutCheckpoint = await childCheckpoint;
    assert.equal(timedOutCheckpoint.status, 1, timedOutCheckpoint.text);
    assert.equal(timedOutCheckpoint.json.action, 'wait_timeout', timedOutCheckpoint.text);

    const handedOff = cli(root, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(handedOff.status, 0, handedOff.text);
    assert.equal(handedOff.json.notification.mode, 'checkpoint-polling');
    assert.equal(Object.hasOwn(handedOff.json, 'hostAction'), false);
    const afterHandoff = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(afterHandoff.tasks[0].currentRework, applied.json.reworkId);
    assert.ok(afterHandoff.tasks[0].reworks.some(item => item.id === applied.json.reworkId));
    assert.equal(afterHandoff.tasks[0].runtimes[0].id, dispatched.json.runId);
    assert.notEqual(afterHandoff.tasks[0].runtimes[0].reworkId, applied.json.reworkId);
    assert.equal(afterHandoff.tasks[0].runtimes.at(-1).reworkId, applied.json.reworkId);
    const resumed = cli(root, 'task', 'checkpoint', 'task-0001', '--design', id,
      '--run-id', dispatched.json.runId, '--wait-for-rework', '--timeout-ms', '5000');
    assert.equal(resumed.status, 0, resumed.text);
    assert.equal(resumed.json.action, 'resume_rework', resumed.text);
    assert.equal(resumed.json.runId, handedOff.json.runId);
    assert.equal(resumed.json.reworkId, applied.json.reworkId);

    const resultFile = path.resolve(root, resumed.json.resultFile);
    await mkdir(path.dirname(resultFile), { recursive: true });
    await writeFile(resultFile, '# 实际产出\n\n返工已完成并更新结果。\n', 'utf8');
    const completionWait = cliAsync(root, 'flow', 'wait', '--design', id, '--interval-ms', '25', '--timeout-ms', '5000');
    await new Promise(resolve => setTimeout(resolve, 75));
    const submitted = cli(root, 'task', 'submit', 'task-0001', '--design', id, '--run-id', resumed.json.runId,
      '--status', 'succeeded', '--summary', '轮询返工完成');
    assert.equal(submitted.status, 0, submitted.text);
    const observedSubmit = await completionWait;
    assert.equal(observedSubmit.status, 0, observedSubmit.text);
    assert.equal(observedSubmit.json.reason, 'state_changed', observedSubmit.text);
    assert.equal(observedSubmit.json.tasks[0].status, 'completed');
    assert.equal(cli(root, 'task', 'review', 'task-0001', '--design', id, '--pass', '--note', '返工通过').status, 0);
    const finished = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(finished.tasks[0].status, 'reviewed');
  } finally { await cleanupWorkspace(root); }
});

test('Copilot 已停止的子代理返工通过 CLI 新窗口启动', async () => {
  const root = await workspace();
  try {
    const codeCommand = await fakeCodeCommand(root);
    const argsFile = path.join(root, 'copilot-rework-args.txt');
    const config = (await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8')).replace(
      'agents:\n  default: copilot\n',
      `agents:\n  default: copilot\n  copilot:\n    command: ${JSON.stringify(codeCommand)}\n`,
    );
    await writeFile(path.join(root, '.spec', 'config.yaml'), config);
    cli(root, 'task', 'start', 'copilot-stopped-rework', '--title', 'Copilot 已停止子会话返工');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', 'Copilot 子任务', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const ledgerPath = path.join(root, 'docs', 'design', id, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'copilot', parallel: false };
    ledger.tasks[0].runtimes[0].agent = 'copilot';
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'copilot-chat', sessionId: 'copilot-child-stopped', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
    const request = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '修复停止会话遗漏的权限分支', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(request.status, 0, request.text);
    const applied = cli(root, 'task', 'request', 'apply', request.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);
    const stopped = cliEnv(root, { LM_SPEC_TEST_ARGS_FILE: argsFile }, 'task', 'rework', 'task-0001', '--session-stopped', '--change', id);
    assert.equal(stopped.status, 0, stopped.text);
    assert.equal(stopped.json.runtimeStatus, 'starting');
    assert.equal(stopped.json.sessionRef.kind, 'copilot-chat');
    assert.equal(stopped.json.sessionRef.sessionId, undefined);
    assert.match(await readFile(argsFile, 'utf8'), /chat --mode agent --new-window/);
    const starting = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(starting.tasks[0].runtimes.at(-1).status, 'starting');
    assert.equal(starting.tasks[0].runtimes.at(-1).sessionRef.kind, 'copilot-chat');
    assert.equal(starting.tasks[0].runtimes.at(-1).sessionRef.sessionId, undefined);
  } finally { await rmAll(root); }
});

test('Copilot 已结束的运行不会被误当成可轮询子会话，确认停止后新窗口接手返工', async () => {
  const root = await workspace();
  try {
    const codeCommand = await fakeCodeCommand(root);
    const argsFile = path.join(root, 'copilot-rework-args.txt');
    const config = (await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8')).replace(
      'agents:\n  default: copilot\n',
      `agents:\n  default: copilot\n  copilot:\n    command: ${JSON.stringify(codeCommand)}\n`,
    );
    await writeFile(path.join(root, '.spec', 'config.yaml'), config);
    cli(root, 'task', 'start', 'copilot-ended-rework', '--title', 'Copilot 已结束子会话返工');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', 'Copilot 子任务', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const ledgerPath = path.join(root, 'docs', 'design', id, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'copilot', parallel: false };
    ledger.tasks[0].runtimes[0].agent = 'copilot';
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'copilot-chat', sessionId: 'copilot-child-finished', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');
    const resultFile = path.join(root, ledger.tasks[0].resultFile);
    await mkdir(path.dirname(resultFile), { recursive: true });
    await writeFile(resultFile, '# 初次结果\n已完成第一版。\n', 'utf8');
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--design', id, '--run-id', dispatched.json.runId,
      '--status', 'succeeded', '--summary', '初次实现完成').status, 0);
    assert.equal(cli(root, 'task', 'review', 'task-0001', '--design', id, '--rework', '--note', '补充遗漏分支').status, 0);
    const completed = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(completed.tasks[0].runtimes[0].status, 'succeeded');
    assert.equal(completed.tasks[0].status, 'rework_requested');

    const withoutStopConfirmation = cli(root, 'task', 'rework', 'task-0001', '--design', id);
    assert.equal(withoutStopConfirmation.status, 1, withoutStopConfirmation.text);
    assert.match(withoutStopConfirmation.text, /--session-stopped/);
    let after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].runtimes.length, 1);
    assert.equal(after.tasks[0].status, 'rework_requested');
    assert.equal(await import('node:fs/promises').then(({ access }) => access(argsFile).then(() => true, () => false)), false);

    const stopped = cliEnv(root, { LM_SPEC_TEST_ARGS_FILE: argsFile }, 'task', 'rework', 'task-0001', '--session-stopped', '--design', id);
    assert.equal(stopped.status, 0, stopped.text);
    const launchArgs = await readFile(argsFile, 'utf8');
    assert.match(launchArgs, /chat --mode agent --new-window/);
    assert.match(launchArgs, /rework-1/);
    assert.match(launchArgs, /SKILL\.md/);
    assert.doesNotMatch(launchArgs, /task checkpoint task-0001/);
    assert.doesNotMatch(launchArgs, /task submit task-0001/);
    assert.ok(launchArgs.includes(path.resolve(root, after.tasks[0].task)), '新窗口应附带原任务文档');
    after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks.length, 1);
    assert.equal(after.tasks[0].runtimes.length, 2);
    assert.equal(after.tasks[0].runtimes[1].reworkId, after.tasks[0].currentRework);
    assert.equal(after.tasks[0].runtimes[1].status, 'starting');
    assert.equal(after.tasks[0].runtimes[1].sessionRef.kind, 'copilot-chat');
    assert.equal(after.tasks[0].runtimes[1].sessionRef.sessionId, undefined);

    const acknowledged = cli(root, 'task', 'progress', 'task-0001', '--design', id, '--run-id', stopped.json.runId,
      '--message', 'Copilot 新会话已开始处理返工');
    assert.equal(acknowledged.status, 0, acknowledged.text);
    after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].runtimes[1].status, 'running');

    const checkpoint = cli(root, 'task', 'checkpoint', 'task-0001', '--design', id, '--run-id', stopped.json.runId);
    assert.equal(checkpoint.status, 0, checkpoint.text);
    assert.equal(checkpoint.json.action, 'continue');
    const updatedResult = path.join(root, after.tasks[0].resultFile);
    await writeFile(updatedResult, '# 返工结果\n已补充遗漏分支并完成回归验证。\n', 'utf8');
    const submitted = cli(root, 'task', 'submit', 'task-0001', '--design', id, '--run-id', stopped.json.runId,
      '--status', 'succeeded', '--summary', '新窗口中的返工完成');
    assert.equal(submitted.status, 0, submitted.text);
    const reviewed = cli(root, 'task', 'review', 'task-0001', '--design', id, '--pass', '--note', '新窗口返工验收通过');
    assert.equal(reviewed.status, 0, reviewed.text);
    after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].status, 'reviewed');
    assert.equal(after.tasks[0].runtimes.at(-1).status, 'succeeded');
  } finally { await rmAll(root); }
});

test('未知原生子会话类型在确认停止后回退到 task 记录的 Codex 执行器', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'codex-stopped-rework', '--title', 'Codex 子会话返工');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', 'Codex 子任务', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);

    const ledgerPath = path.join(root, 'docs', 'design', id, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].execution = { mode: 'subagent', agent: 'codex', parallel: false };
    ledger.tasks[0].runtimes[0].agent = 'codex';
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'codex-native-child', sessionId: 'codex-child-1', workspaceRoot: root };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    const request = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补充 Codex 子任务遗漏的验收', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(request.status, 0, request.text);
    assert.equal(cli(root, 'task', 'request', 'apply', request.json.id, '--change', id).status, 0);

    const handedOff = cli(root, 'task', 'rework', 'task-0001', '--session-stopped', '--change', id);
    assert.equal(handedOff.status, 0, handedOff.text);
    assert.equal(handedOff.json.tool, 'codex-native-subagent');
    assert.match(handedOff.json.instructions, /原生子代理委派/);
    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks.length, 1);
    assert.equal(after.tasks[0].runtimes.length, 2);
    assert.equal(after.tasks[0].runtimes[1].reworkId, 'rework-1');
    assert.equal(after.tasks[0].status, 'running');
  } finally { await rmAll(root); }
});

test('子代理提出针对原 task 的返工请求时，暂存项保留目标 task ID', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'child-rework-request', '--title', '子代理返工请求');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const staged = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补上遗漏的错误状态验收', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(staged.status, 0, staged.text);
    assert.equal(staged.json.targetTaskId, 'task-0001');
    const listed = cli(root, 'task', 'request', 'list', '--change', id);
    assert.equal(listed.json.pendingRequests.length, 1);
    assert.equal(listed.json.pendingRequests[0].targetTaskId, 'task-0001');
    const applied = cli(root, 'task', 'request', 'apply', staged.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);
    assert.equal(applied.json.reworkId, 'rework-1');
    const checkpoint = cli(root, 'task', 'checkpoint', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(checkpoint.status, 0, checkpoint.text);
    assert.equal(checkpoint.json.action, 'pause_for_rework');
    assert.match(checkpoint.json.brief, /补上遗漏的错误状态验收/);
    const handedBack = cli(root, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(handedBack.status, 0, handedBack.text);
    assert.equal(handedBack.json.reworkId, 'rework-1');
    const staleRunRequest = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '旧会话不能覆盖新一轮任务', '--source-task', 'task-0001', '--run-id', dispatched.json.runId, '--change', id);
    assert.equal(staleRunRequest.status, 1, staleRunRequest.text);
    assert.match(staleRunRequest.text, /不是来源 task .*当前有效运行/);
    const finalLedger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(finalLedger.tasks.length, 1);
    assert.equal(finalLedger.tasks[0].runtimes.length, 2);
    assert.equal(finalLedger.tasks[0].runtimes[0].status, 'paused_for_rework');
    assert.equal(finalLedger.tasks[0].runtimes[1].reworkId, 'rework-1');
    assert.equal(finalLedger.tasks[0].status, 'running');
  } finally { await rmAll(root); }
});

test('主会话 inline 任务收到返工时，先检查点暂停再由主会话以新 runId 继续', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'main-inline-rework', '--title', '主会话返工');
    const id = await changeId(root);
    const ref = path.join(root, 'docs', 'design', id);
    await writeFile(path.join(ref, 'index.md'), '# 需求\n初始范围\n');
    cli(root, 'task', 'add', 'discovery', '--title', '主会话任务', '--change', id);
    const firstDispatch = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(firstDispatch.status, 0, firstDispatch.text);

    const staged = cli(root, 'task', 'request', 'add', '--kind', 'user-rework', '--target-task', 'task-0001',
      '--content', '补充异常返回值处理', '--change', id);
    assert.equal(staged.status, 0, staged.text);
    assert.equal(staged.json.reportedFrom.kind, 'main');
    const applied = cli(root, 'task', 'request', 'apply', staged.json.id, '--change', id);
    assert.equal(applied.status, 0, applied.text);

    const premature = cli(root, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(premature.status, 1, premature.text);
    assert.match(premature.text, /仍在执行/);
    let ledger = JSON.parse(await readFile(path.join(ref, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].runtimes.length, 1);

    const checkpoint = cli(root, 'task', 'checkpoint', 'task-0001', '--run-id', firstDispatch.json.runId, '--change', id);
    assert.equal(checkpoint.status, 0, checkpoint.text);
    assert.equal(checkpoint.json.action, 'pause_for_rework');
    const handedBack = cli(root, 'task', 'rework', 'task-0001', '--change', id);
    assert.equal(handedBack.status, 0, handedBack.text);
    assert.notEqual(handedBack.json.runId, firstDispatch.json.runId);

    await writeFile(path.join(ref, 'results', 'task-0001.md'), '# 返工结果\n处理异常返回值\n');
    const submitted = cli(root, 'task', 'submit', 'task-0001', '--run-id', handedBack.json.runId,
      '--status', 'succeeded', '--summary', '已补充异常处理', '--change', id);
    assert.equal(submitted.status, 0, submitted.text);
    assert.equal(cli(root, 'task', 'review', 'task-0001', '--pass', '--note', '返工通过', '--change', id).status, 0);
    ledger = JSON.parse(await readFile(path.join(ref, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks.length, 1);
    assert.equal(ledger.tasks[0].id, 'task-0001');
    assert.equal(ledger.tasks[0].runtimes.length, 2);
    assert.equal(ledger.tasks[0].reworks[0].status, 'reviewed');
  } finally { await rmAll(root); }
});

test('独立需求与范围变化由主子会话提交为新平铺 task，不复用来源子会话', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'request-new-task', '--title', '新增任务请求');
    const id = await changeId(root);
    const ref = path.join(root, 'docs', 'design', id);
    const indexFile = path.join(ref, 'index.md');
    await writeFile(indexFile, '# 需求\n初始范围\n');

    const mainRequest = cli(root, 'task', 'request', 'add', '--kind', 'user-addition', '--node', 'discovery',
      '--content', '增加导出记录查询', '--change', id);
    assert.equal(mainRequest.status, 0, mainRequest.text);
    assert.equal(mainRequest.json.reportedFrom.kind, 'main');
    const beforeDesignUpdate = cli(root, 'task', 'add', 'discovery', '--title', '新增导出记录查询', '--request', mainRequest.json.id, '--change', id);
    assert.equal(beforeDesignUpdate.status, 1, beforeDesignUpdate.text);
    assert.match(beforeDesignUpdate.text, /index.md/);

    await writeFile(indexFile, '# 需求\n初始范围\n\n## 新增范围\n增加导出记录查询\n');
    const mainTask = cli(root, 'task', 'add', 'discovery', '--title', '新增导出记录查询', '--request', mainRequest.json.id,
      '--mode', 'subagent', '--agent', 'dsh', '--parallel', '--write-scope', 'src/exports', '--change', id);
    assert.equal(mainTask.status, 0, mainTask.text);
    assert.equal(mainTask.json.message, '任务已登记：task-0001');

    const firstDispatch = cli(root, 'task', 'dispatch', 'task-0001', '--change', id);
    assert.equal(firstDispatch.status, 0, firstDispatch.text);
    assert.equal(firstDispatch.json.tool, 'subagent');

    const childRequest = cli(root, 'task', 'request', 'add', '--kind', 'scope-change', '--node', 'discovery',
      '--content', '导出记录支持按操作人筛选', '--source-task', 'task-0001', '--run-id', firstDispatch.json.runId, '--change', id);
    assert.equal(childRequest.status, 0, childRequest.text);
    assert.equal(childRequest.json.reportedFrom.kind, 'subagent');
    assert.equal(childRequest.json.reportedFrom.taskId, 'task-0001');
    assert.equal(childRequest.json.reportedFrom.runId, firstDispatch.json.runId);

    await writeFile(indexFile, '# 需求\n初始范围\n\n## 新增范围\n增加导出记录查询，并支持按操作人筛选。\n');
    const childTask = cli(root, 'task', 'add', 'discovery', '--title', '增加操作人筛选', '--request', childRequest.json.id,
      '--parallel', '--write-scope', 'src/export-filters', '--change', id);
    assert.equal(childTask.status, 0, childTask.text);
    assert.equal(childTask.json.message, '任务已登记：task-0002');
    const ledgerFile = path.join(ref, 'tasks.json');
    let ledger = JSON.parse(await readFile(ledgerFile, 'utf8'));
    assert.equal(ledger.tasks.length, 2);
    assert.equal(ledger.tasks[1].origin.kind, 'scope-change');
    assert.equal(ledger.tasks[1].origin.reportedFrom.taskId, 'task-0001');
    assert.equal(ledger.tasks[1].execution.mode, 'subagent');
    assert.equal(ledger.tasks[1].execution.agent, 'dsh');

    const secondDispatch = cli(root, 'task', 'dispatch', 'task-0002', '--change', id);
    assert.equal(secondDispatch.status, 0, secondDispatch.text);
    assert.equal(secondDispatch.json.tool, 'subagent');
    assert.notEqual(secondDispatch.json.runId, firstDispatch.json.runId);
    assert.match(secondDispatch.json.arguments.prompt, /task-0002/);
    ledger = JSON.parse(await readFile(ledgerFile, 'utf8'));
    assert.equal(ledger.tasks.length, 2, '新增范围只登记一个新的平铺任务');
    assert.equal(ledger.tasks[1].runtimes[0].id, secondDispatch.json.runId);
  } finally { await rmAll(root); }
});

test('返工拒绝仍存在的旧项目工作区，不启动宿主也不预留新运行', async () => {
  const root = await workspace();
  const oldWorkspace = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-old-workspace-'));
  try {
    cli(root, 'task', 'start', 'rework-stale-workspace', '--title', '旧工作区保护');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    const designRoot = path.join(root, 'docs', 'design', id);
    await writeFile(path.join(designRoot, 'results', 'task-0001.md'), '# 调研结果\n');
    await writeFile(path.join(designRoot, 'index.md'), '# 需求\n范围已确认\n');
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '初次完成', '--change', id).status, 0);
    assert.equal(cli(root, 'task', 'review', 'task-0001', '--rework', '--note', '修正旧工作区结果', '--change', id).status, 0);

    const ledgerPath = path.join(designRoot, 'tasks.json');
    const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
    ledger.tasks[0].runtimes[0].sessionRef = { kind: 'dsh-headless', sessionId: 'session-existing', workspaceRoot: oldWorkspace };
    await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, 'utf8');

    const command = path.join(root, 'fake-dsh.cmd');
    const marker = path.join(root, 'dsh-was-launched.txt');
    await writeFile(command, '@echo off\r\necho invoked > "%LM_SPEC_DSH_TEST_MARKER%"\r\nexit /b 0\r\n', 'utf8');
    const result = cliEnv(root, {
      CODEX_THREAD_ID: '',
      LM_SPEC_DSH_CLI: command,
      LM_SPEC_DSH_TEST_MARKER: marker,
    }, 'task', 'rework', 'task-0001', '--change', id);

    assert.equal(result.status, 1, result.text);
    assert.match(result.text, /工作区.*当前项目/);
    await assert.rejects(readFile(marker, 'utf8'), { code: 'ENOENT' });
    const after = JSON.parse(await readFile(ledgerPath, 'utf8'));
    assert.equal(after.tasks[0].status, 'rework_requested');
    assert.match(after.tasks[0].diagnostic, /工作区/);
    assert.equal(after.tasks[0].runtimes.length, 1, '工作区不匹配时不能创建返工运行');
  } finally {
    await rmAll(root);
    await rmAll(oldWorkspace);
  }
});

test('VS Code 中 Copilot 子代理通过 code chat 新窗口启动并写入无 session ID 的账本记录', async () => {
  const root = await workspace();
  try {
    const targetRoot = path.join(root, 'target-repository');
    await mkdir(path.join(targetRoot, 'src'), { recursive: true });
    const gitInit = spawnSync('git', ['init', targetRoot], { encoding: 'utf8' });
    assert.equal(gitInit.status, 0, gitInit.stderr);
    const codeCommand = await fakeCodeCommand(root);
    const argsFile = path.join(root, 'copilot-chat-args.txt');
    const config = (await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8')).replace(
      'agents:\n  default: copilot\n',
      `agents:\n  default: copilot\n  copilot:\n    command: ${JSON.stringify(codeCommand)}\n`,
    );
    await writeFile(path.join(root, '.spec', 'config.yaml'), config);
    cli(root, 'task', 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--write-scope', targetRoot, '--mode', 'subagent', '--change', id);

    const dispatched = cliEnv(root, { VSCODE_AGENT: '1', DSH_SHELL: '', DSH_AGENT: '', LM_SPEC_TEST_ARGS_FILE: argsFile }, 'task', 'dispatch', 'task-0001', '--agent', 'copilot', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    assert.equal(dispatched.json.executor, 'copilot');
    assert.equal(dispatched.json.runtimeStatus, 'starting');
    assert.equal(dispatched.json.sessionRef.kind, 'copilot-chat');
    assert.equal(dispatched.json.sessionRef.sessionId, undefined);
    const launchedArgs = await readFile(argsFile, 'utf8');
    assert.match(launchedArgs, /chat --mode agent --new-window/);
    assert.match(launchedArgs, /--add-file/);
    assert.match(launchedArgs, /SKILL\.md/);
    assert.doesNotMatch(launchedArgs, /task checkpoint task-0001/);
    assert.doesNotMatch(launchedArgs, /task submit task-0001/);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].status, 'running');
    assert.equal(ledger.tasks[0].runtimes[0].agent, 'copilot');
    assert.equal(ledger.tasks[0].runtimes[0].status, 'starting', 'CLI 进程送达不能代替 Copilot 子会话开始执行的确认');
    assert.equal(ledger.tasks[0].runtimes[0].sessionRef.kind, 'copilot-chat');
    assert.equal(ledger.tasks[0].runtimes[0].sessionRef.workspaceRoot, targetRoot);
    const timedOutWait = cli(root, 'flow', 'wait', '--design', id, '--interval-ms', '25', '--timeout-ms', '100', '--full');
    assert.equal(timedOutWait.status, 0, timedOutWait.text);
    assert.equal(timedOutWait.json.reason, 'timeout');
    assert.equal(timedOutWait.json.tasks[0].runtimeStatus, 'starting', '等待超时保留为未确认状态，不自动失败或重派');
    const progress = cli(root, 'task', 'progress', 'task-0001', '--design', id, '--run-id', dispatched.json.runId,
      '--message', 'Copilot 子会话已开始处理任务');
    assert.equal(progress.status, 0, progress.text);
    const acknowledged = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(acknowledged.tasks[0].runtimes[0].status, 'running', '子会话的首次进度回报才确认 runtime running');
    cli(root, 'task', 'reset', 'task-0001', '--note', '结束无关启动确认用例', '--design', id);

    const failedScope = path.join(targetRoot, 'failed-start');
    await mkdir(failedScope, { recursive: true });
    const failedTaskAdded = cli(root, 'task', 'add', 'discovery', '--title', '模型请求失败的子任务', '--write-scope', failedScope, '--mode', 'subagent', '--change', id);
    assert.equal(failedTaskAdded.status, 0, failedTaskAdded.text);
    const failedDispatch = cliEnv(root, { VSCODE_AGENT: '1', DSH_SHELL: '', DSH_AGENT: '', LM_SPEC_TEST_ARGS_FILE: argsFile }, 'task', 'dispatch', 'task-0002', '--agent', 'copilot', '--change', id);
    assert.equal(failedDispatch.status, 0, failedDispatch.text);
    assert.ok(failedDispatch.json.runId, failedDispatch.text);
    const failed = cli(root, 'task', 'progress', 'task-0002', '--design', id, '--run-id', failedDispatch.json.runId,
      '--source', 'host', '--host-status', 'failed', '--message', 'Copilot 请求失败：HTTP 403');
    assert.equal(failed.status, 0, failed.text);
    assert.equal(failed.json.agentStatus, 'blocked');
    const afterFailure = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(afterFailure.tasks[1].status, 'blocked', '宿主启动失败必须结束 in-flight task，并为主会话提供恢复入口');
    assert.equal(afterFailure.tasks[1].runtimes[0].status, 'failed');
    assert.equal(afterFailure.tasks[1].runtimes[0].activity.hostStatus, 'failed');
    assert.match(afterFailure.tasks[1].runtimes[0].activity.message, /HTTP 403/);
    const failedWait = cli(root, 'flow', 'wait', '--design', id, '--interval-ms', '25', '--timeout-ms', '100', '--full');
    assert.equal(failedWait.status, 0, failedWait.text);
    assert.equal(failedWait.json.reason, 'actionable');
    assert.equal(failedWait.json.flowStatus, 'blocked');
    assert.match(failedWait.json.nextActions.join('\n'), /task list --status blocked/);
    const reset = cli(root, 'task', 'reset', 'task-0002', '--note', '宿主模型恢复后重试', '--design', id);
    assert.equal(reset.status, 0, reset.text);
    const retried = cliEnv(root, { VSCODE_AGENT: '1', DSH_SHELL: '', DSH_AGENT: '', LM_SPEC_TEST_ARGS_FILE: argsFile }, 'task', 'dispatch', 'task-0002', '--agent', 'copilot', '--change', id);
    assert.equal(retried.status, 0, retried.text);
    assert.equal(retried.json.runtimeStatus, 'starting');
    assert.notEqual(retried.json.runId, failedDispatch.json.runId);
    const afterRetry = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(afterRetry.tasks[1].status, 'running');
    assert.equal(afterRetry.tasks[1].runtimes.length, 2, '恢复派发必须保留失败运行并追加新 runId');
  } finally { await rmAll(root); }
});

test('没有可用默认执行器时派发前拒绝且不改变任务状态', async () => {
  const root = await workspace();
  try {
    const config = (await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8')).replace('agents:\n  default: copilot\n', 'agents: {}\n');
    await writeFile(path.join(root, '.spec', 'config.yaml'), config);
    cli(root, 'task', 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);

    const dispatched = cliEnv(root, { VSCODE_AGENT: '1', DSH_SHELL: '', DSH_AGENT: '' }, 'task', 'dispatch', 'task-0001', '--change', id);
    assert.equal(dispatched.status, 1);
    assert.match(dispatched.text, /无法确认当前 Agent.*--agent/);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].status, 'pending');
    assert.equal(ledger.tasks[0].dispatch, undefined);
    assert.deepEqual(ledger.tasks[0].runtimes, []);
  } finally { await rmAll(root); }
});

test('Copilot 缺少可用 VS Code CLI 时子窗口派发阻塞', async () => {
  const root = await workspace();
  try {
    const config = (await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8')).replace(
      'agents:\n  default: copilot\n',
      `agents:\n  default: copilot\n  copilot:\n    command: ${JSON.stringify(path.join(root, 'missing-copilot.exe'))}\n`,
    );
    await writeFile(path.join(root, '.spec', 'config.yaml'), config);
    cli(root, 'task', 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);

    const dispatched = cliEnv(root, { VSCODE_AGENT: '1', DSH_SHELL: '', DSH_AGENT: '' }, 'task', 'dispatch', 'task-0001', '--agent', 'copilot', '--change', id);
    assert.equal(dispatched.status, 1, dispatched.text);
    assert.match(dispatched.json.reason, /启动 Copilot 聊天失败|无法启动 VS Code CLI/);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].status, 'blocked');
    assert.equal(ledger.tasks[0].runtimes[0].status, 'blocked');
    assert.equal(ledger.tasks[0].runtimes[0].agent, 'copilot');
  } finally { await rmAll(root); }
});

test('Copilot code-check node start 通过 VS Code CLI 打开独立子窗口', async () => {
  const root = await workspace();
  try {
    const codeCommand = await fakeVsCodeCliCommand(root);
    const argsFile = path.join(root, 'copilot-node-args.txt');
    await writeFile(path.join(root, '.spec', 'flows', 'standard.yaml'), [
      'version: 2', 'name: standard', 'nodes:',
      '  - id: review', '    name: 代码审查', '    type: code-check', '    execution: { mode: subagent }',
      '    instructions: 只读审查并通过 node report 返回结论。', '',
    ].join('\n'));
    const config = (await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8')).replace(
      'agents:\n  default: copilot\n',
      `agents:\n  default: copilot\n  copilot:\n    command: ${JSON.stringify(codeCommand)}\n`,
    );
    await writeFile(path.join(root, '.spec', 'config.yaml'), config);
    cli(root, 'task', 'start', 'copilot-code-check', '--title', 'Copilot 独立审查');
    const id = await changeId(root);
    const started = cliEnv(root, { CODEX_THREAD_ID: '', VSCODE_AGENT: '1', DSH_SHELL: '', DSH_AGENT: '', LM_SPEC_TEST_ARGS_FILE: argsFile },
      'node', 'start', 'review', '--design', id);
    assert.equal(started.status, 0, started.text);
    assert.equal(started.json.executor, 'copilot-chat-window');
    assert.ok(started.json.runId);
    assert.match(await readFile(argsFile, 'utf8'), /chat --mode agent --new-window/);
    const launchedArgs = await readFile(argsFile, 'utf8');
    assert.match(launchedArgs, new RegExp(`node report review --run-id ${started.json.runId}`));
  } finally { await rmAll(root); }
});

test('DSH 环境输出简报与技能路径，CLI 操作教程由技能承担', async () => {
  const root = await workspace();
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await mkdir(path.join(root, '.agents', 'skills', 'test-skill'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'test-skill', 'SKILL.md'), '# Skill injection evidence\n');
    await writeFile(path.join(root, '.spec', 'flows', 'handoff.yaml'), [
      'version: 2', 'name: handoff', 'title: Native handoff test', 'nodes:',
      '  - id: implementation', '    type: agent', '    lifecycle: { routing: [{ id: implementation-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }', '    resources: { mode: all, items: [{ type: skill, name: test-skill }] }',
      '    instructions: Implement the task.', '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 1', 'flows:', '  enabled: [standard, handoff]', '  default: handoff',
      'output:', '  root: docs', '  features:', '    dir: features', '  changes:', '    dir: design',
      'agents:', '  default: copilot', '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\ninitialization:\n  skills: [test-skill]\n');
    cli(root, 'task', 'start', 'demo', '--title', '示例', '--flow', 'handoff');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'implementation', '--title', '实现', '--change', id);
    // DSH 环境不启动独立 headless 进程，而输出由当前主 Agent 调用宿主原生工具的任务包。
    const inDsh = cliEnv(root, { DSH_SHELL: '1' }, 'task', 'dispatch', 'task-0001', '--change', id);
    assert.equal(inDsh.status, 0, inDsh.text);
    assert.equal(inDsh.json.executor, 'dsh-native-subagent');
    assert.equal(inDsh.json.tool, 'subagent');
    assert.deepEqual(inDsh.json.skills.map(skill => skill.name), ['test-skill']);
    assert.doesNotMatch(inDsh.json.arguments.prompt, /缺失技能：test-skill/);
    assert.match(inDsh.json.arguments.prompt, /# lm-spec 任务简报/);
    assert.match(inDsh.json.arguments.prompt, /\.agents\\skills\\test-skill\\SKILL\.md/);
    assert.doesNotMatch(inDsh.json.arguments.prompt, /Skill injection evidence/);
    assert.match(inDsh.json.arguments.prompt, /按当前工作区可用的 lm-spec 技能/);
    assert.doesNotMatch(inDsh.json.arguments.prompt, /lm-spec task submit task-0001/);
    assert.doesNotMatch(inDsh.json.arguments.prompt, /lm-spec task progress task-0001/);
    const before = cli(root, 'task', 'status', '--change', id);
    assert.match(before.text, /任务 1（running\/状态未知）/);
    const unknown = cli(root, 'task', 'progress', 'task-0001', '--design', id, '--run-id', inDsh.json.runId, '--source', 'host', '--session-id', 'child-1', '--host-status', 'unknown', '--message', '当前宿主没有状态记录');
    assert.equal(unknown.status, 0, unknown.text);
    assert.equal(unknown.json.agentStatus, 'unknown');
    let ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].runtimes[0].status, 'starting', '未知宿主状态不能被记作真实运行');
    const reported = cli(root, 'task', 'progress', 'task-0001', '--design', id, '--run-id', inDsh.json.runId, '--source', 'host', '--session-id', 'child-1', '--message', 'DSH 子代理已启动');
    assert.equal(reported.status, 0, reported.text);
    assert.equal(reported.json.agentStatus, 'running');
    const hostCompleted = cli(root, 'task', 'progress', 'task-0001', '--design', id, '--run-id', inDsh.json.runId, '--source', 'host', '--session-id', 'child-1', '--host-status', 'completed', '--message', 'DSH 子代理已完成');
    assert.equal(hostCompleted.status, 0, hostCompleted.text);
    assert.equal(hostCompleted.json.agentStatus, 'completed');
    const displayed = cli(root, 'task', 'status', '--design', id);
    assert.match(displayed.text, /任务 1（running\/已完成）/);
    ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].runtimes[0].status, 'running');
    assert.equal(ledger.tasks[0].runtimes[0].sessionRef.sessionId, 'child-1');
  } finally { await rmAll(root); }
});

test('Codex 子代理派发传递技能文件路径，保留 starting 直到宿主回报会话', async () => {
  const root = await workspace();
  try {
    await mkdir(path.join(root, '.agents', 'skills', 'test-skill'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'test-skill', 'SKILL.md'), '# TDD injection evidence\n');
    await writeFile(path.join(root, '.spec', 'flows', 'handoff.yaml'), [
      'version: 2', 'name: handoff', 'title: Codex handoff test', 'nodes:',
      '  - id: implementation', '    type: agent', '    lifecycle: { routing: [{ id: implementation-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }',
      '    resources: { mode: all, items: [{ type: skill, name: test-skill }, { type: mcp, name: yunxiao, tools: [get_work_item], required: true, instructions: 查询云效任务 }] }',
      '    instructions: Implement the task.', '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 1', 'flows:', '  enabled: [standard, handoff]', '  default: handoff',
      'output:', '  root: docs', '  features:', '    dir: features', '  changes:', '    dir: design',
      'resources:', '  skills: [test-skill]', '  mcps: [yunxiao]', '  mcpMode: gateway',
      'agents:', '  default: codex', '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\ninitialization:\n  skills: [test-skill]\n  mcps: [yunxiao]\n');
    cli(root, 'task', 'start', 'demo', '--title', '示例', '--flow', 'handoff');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'implementation', '--title', '实现', '--mode', 'subagent', '--agent', 'codex');

    const dispatched = cliEnv(root, { CODEX_THREAD_ID: 'parent-session' }, 'task', 'dispatch', 'task-0001', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    assert.equal(dispatched.json.executor, 'codex-native-subagent');
    assert.equal(dispatched.json.tool, 'codex-native-subagent');
    assert.deepEqual(dispatched.json.skills.map(skill => skill.name), ['test-skill']);
    assert.match(dispatched.json.arguments.prompt, /\.agents\\skills\\test-skill\\SKILL\.md/);
    assert.doesNotMatch(dispatched.json.arguments.prompt, /TDD injection evidence/);
    assert.ok(dispatched.json.arguments.files.some(file => file.endsWith(path.join('.agents', 'skills', 'test-skill', 'SKILL.md'))));
    assert.match(dispatched.json.arguments.prompt, /yunxiao.*get_work_item/);
    assert.match(dispatched.json.instructions, /不要启动 codex exec/);

    const status = cli(root, 'task', 'status', '--change', id);
    assert.match(status.text, /running\/状态未知/);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].status, 'running');
    assert.equal(ledger.tasks[0].runtimes[0].status, 'starting');
    assert.equal(ledger.tasks[0].runtimes[0].sessionRef?.sessionId, undefined);
  } finally { await cleanupWorkspace(root); }
});

test('内置流程的占位符全部可解析，产出路径按需求目录生成', async () => {
  const root = await workspace();
  try {
    cli(root, 'task', 'start', 'demo', '--title', '示例', '--flow', 'standard');
    const id = await changeId(root);
    const brief = path.join(root, 'docs', 'design', id, 'tasks');
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    const content = await readFile(path.join(brief, 'task-0001.md'), 'utf8');
    assert.ok(!/\{[a-zA-Z_][\w]*\}/.test(content), `简报残留未解析占位符:\n${content}`);
    assert.match(content, new RegExp(`docs/design/${id}/results/task-0001\\.md`));
  } finally { await rmAll(root); }
});

test('front-end 流程可解析节点声明的技能与 MCP，并生成同名产出路径', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 2', 'flows:', '  enabled: [standard, front-end]', '  default: standard',
      'output:', '  root: docs', '  features:', '    dir: features', '  changes:', '    dir: design',
      'resources:', '  skills: [brainstorming, api-contract, gitnexus, test-driven-development]', '  mcps: [yunxiao, figma]',
      'agents:', '  default: copilot', '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nfeatures:\n  mode: module\nresources:\n  skills: [brainstorming, api-contract, gitnexus, test-driven-development]\ninitialization:\n  skills: [brainstorming, api-contract, gitnexus]\n  mcps: [yunxiao, figma]\n');
    await mkdir(path.join(root, '.agents', 'skills', 'test-driven-development'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'test-driven-development', 'SKILL.md'), '# TDD fixture\n');
    await mkdir(path.join(root, '.agents', 'skills', 'brainstorming'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'brainstorming', 'SKILL.md'), '# Brainstorming fixture\n');
    await mkdir(path.join(root, '.agents', 'skills', 'api-contract'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'api-contract', 'SKILL.md'), '# API contract fixture\n');
    await mkdir(path.join(root, '.agents', 'skills', 'gitnexus'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'gitnexus', 'SKILL.md'), '# GitNexus fixture\n');
    const setup = cli(root, 'setup');
    assert.equal(setup.status, 0, setup.text);
    assert.equal(setup.json.resources.skills.find(item => item.name === 'test-driven-development')?.missing, false, setup.text);
    const pageStart = cli(root, 'task', 'start', 'page', '--title', '订单页', '--flow', 'front-end');
    assert.ok(pageStart.json.next.some(action => action.includes('node prompt p1-discovery')));
    const id = await changeId(root);
    const discoveryInput = cli(root,'node','input','p1-discovery','--answers-json','{"resources":["none"]}');
    assert.equal(discoveryInput.status, 0, discoveryInput.text);
    assert.equal(cli(root, 'node', 'complete', 'p1-discovery', '--change', id).status, 0);
    assert.equal(cli(root, 'task', 'confirm', 'p1-approval', '--note', '需求范围已确认', '--change', id).status, 0);
    const summaryPrompt = cli(root, 'node', 'prompt', 'p2-summary', '--change', id);
    assert.equal(summaryPrompt.status, 0, summaryPrompt.text);
    assert.match(summaryPrompt.text, /api-contract/);
    assert.match(summaryPrompt.text, /lm-swagger/);
    assert.equal(cli(root,'node','input','p2-summary','--answers-json','{"resources":["none"]}').status,0);
    assert.equal(cli(root, 'node', 'complete', 'p2-summary', '--change', id).status, 0);
    const pendingPrompt = cli(root, 'node', 'prompt', 'p3-split', '--change', id);
    assert.equal(pendingPrompt.status, 1, '未就绪节点不能生成执行输入');
    assert.match(pendingPrompt.text, /pending|前置未满足/);
    const approvalPrompt = cli(root, 'node', 'prompt', 'p2-approval', '--change', id);
    assert.equal(approvalPrompt.status, 0, approvalPrompt.text);
    assert.match(approvalPrompt.text, /技术实现要点、取舍与风险是否确认/);
    assert.equal(cli(root, 'task', 'confirm', 'p2-approval', '--note', '技术要点确认', '--change', id).status, 0);
    const documentPrompt = cli(root, 'node', 'prompt', 'p2-document', '--change', id);
    assert.equal(documentPrompt.status, 0, documentPrompt.text);
    assert.match(documentPrompt.text, /完整填写技术文档/);
    assert.match(documentPrompt.text, /可用资源（按声明顺序）\n- 无声明/);
    assert.match(documentPrompt.text, /p2-summary \(conversation\).*聊天窗/);
    assert.match(documentPrompt.text, /p2-approval \(decision\).*技术要点确认/);
    await writeFile(path.join(root, 'docs', 'design', id, 'index.md'), '# 订单页技术方案\n', 'utf8');
    assert.equal(cli(root, 'node', 'complete', 'p2-document', '--change', id).status, 0);
    const splitPrompt = cli(root, 'node', 'prompt', 'p3-split', '--change', id);
    assert.equal(splitPrompt.status, 0, splitPrompt.text);
    assert.match(splitPrompt.text, new RegExp(`p2-document.*docs/design/${id}/index\\.md`));
    assert.match(splitPrompt.text, /预期产出\n- 无文件产出/);
    const added = cli(root, 'task', 'add', 'p3-split', '--title', '页面实现任务', '--mode', 'inline', '--change', id);
    assert.equal(added.status, 0, added.text);
    const taskId = added.json.message.match(/任务已登记：([^\s]+)/)[1];
    assert.equal(cli(root, 'node', 'complete', 'p3-split', '--change', id).status, 0);
    const implementationInput = cli(root,'node','input','p4-implement','--answers-json','{"resources":["skill:test-driven-development","skill:gitnexus"],"defaultExecution":"subagent"}','--change',id);
    assert.equal(implementationInput.status,0,implementationInput.text);
    const dispatched = cli(root, 'task', 'dispatch', taskId, '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const brief = await readFile(path.join(root, 'docs', 'design', id, 'tasks', `${taskId}.md`), 'utf8');
    assert.ok(!/\{[a-zA-Z_][\w.]*\}/.test(brief), `页面简报残留占位符:\n${brief}`);
    assert.deepEqual(dispatched.json.resources.map(i=>i.name), ['test-driven-development', 'gitnexus']);
    assert.match(brief, new RegExp(`docs/design/${id}/results/${taskId}\\.md`));
  } finally { await rmAll(root); }
});

async function rmAll(root) { await cleanupWorkspace(root); }

test('新任务生成可定制任务文件并在派发时保留用户编辑', async () => {
  const root = await workspace();
  try {
    const configPath = path.join(root, '.spec', 'config.yaml');
    await writeFile(configPath, (await readFile(configPath, 'utf8')).replace('version: 1', 'version: 2'));
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\noutput:\n  design:\n    tasksDir: work-items\n');
    const started = cli(root, 'task', 'start', 'demo', '--title', '示例');
    assert.equal(started.status, 0, started.text);
    const id = await changeId(root);
    const ref = path.join(root, 'docs', 'design', id);
    const added = cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    assert.equal(added.status, 0, added.text);
    const initialLedger = JSON.parse(await readFile(path.join(ref, 'tasks.json'), 'utf8'));
    assert.equal(initialLedger.tasks[0].execution.mode, 'subagent');
    const taskFile = path.join(ref, 'work-items', 'task-0001.md');
    await writeFile(taskFile, '# 用户自定义任务\n');
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    assert.equal(await readFile(taskFile, 'utf8'), '# 用户自定义任务\n');
    const ledger = JSON.parse(await readFile(path.join(ref, 'tasks.json'), 'utf8'));
    assert.match(ledger.tasks[0].task, /work-items\/task-0001\.md$/);
    assert.equal(ledger.tasks[0].execution.mode, 'inline');
    assert.equal(ledger.tasks[0].runtimes.length, 1);
    assert.ok(!(await readdir(ref)).includes('briefs'));
  } finally { await rmAll(root); }
});

test('CLI 通过 --design 指定需求并写入 designId', async () => {
  const root = await workspace();
  try {
    assert.equal(cli(root, 'task', 'start', 'one', '--title', '一').status, 0);
    const id = await changeId(root);
    assert.equal(cli(root, 'task', 'start', 'two', '--title', '二').status, 0);
    const result = cli(root, 'task', 'add', 'discovery', '--title', '调研', '--design', id);
    assert.equal(result.status, 0, result.text);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.designId, id);
    assert.equal(ledger.changeId, undefined);
  } finally { await rmAll(root); }
});

test('提交必须带当前运行 ID，旧运行与未完成启动不得提交', async () => {
  const root = await workspace();
  try {
    assert.equal(cli(root, 'task', 'start', 'run-id', '--title', '验证运行').status, 0);
    const id = await changeId(root);
    assert.equal(cli(root, 'task', 'add', 'discovery', '--title', '调研', '--design', id).status, 0);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--design', id, '--manual');
    assert.equal(dispatched.status, 0, dispatched.text);
    assert.match(dispatched.json.runId, /^run-/);
    const ref = path.join(root, 'docs', 'design', id);
    await writeFile(path.join(ref, 'results', 'task-0001.md'), '# 结果\n');
    const run = (...args) => spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8' });
    const missing = run('task', 'submit', 'task-0001', '--design', id, '--status', 'succeeded', '--summary', '完成');
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /run-id/);
    const stale = run('task', 'submit', 'task-0001', '--design', id, '--status', 'succeeded', '--summary', '完成', '--run-id', 'run-stale');
    assert.notEqual(stale.status, 0);
    assert.match(stale.stderr, /运行 ID/);
    const submitted = run('task', 'submit', 'task-0001', '--design', id, '--status', 'succeeded', '--summary', '完成', '--run-id', dispatched.json.runId);
    assert.equal(submitted.status, 0, submitted.stderr);
  } finally { await rmAll(root); }
});
