import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const bin = path.resolve('bin/lm-spec.js');

function cli(root, ...args) {
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8' });
  const text = `${result.stdout}${result.stderr}`;
  let json;
  try { json = JSON.parse(result.stdout); } catch { /* 文本输出 */ }
  return { status: result.status, text, json };
}

function cliEnv(root, env, ...args) {
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8', env: { ...process.env, ...env } });
  const text = `${result.stdout}${result.stderr}`;
  let json;
  try { json = JSON.parse(result.stdout); } catch { /* 文本输出 */ }
  return { status: result.status, text, json };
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
  return root;
}

async function changeId(root) {
  return (await readdir(path.join(root, 'docs', 'design')))[0];
}

test('门控阻止跳过前置：未调研不能建下游任务，也不能提前确认', async () => {
  const root = await workspace();
  try {
    assert.equal(cli(root, 'start', 'demo', '--title', '示例').status, 0);
    const id = await changeId(root);
    const blocked = cli(root, 'task', 'add', 'design-and-plan', '--title', '方案', '--change', id);
    assert.equal(blocked.status, 1);
    assert.match(blocked.text, /前置未满足/);
    const early = cli(root, 'confirm', 'discovery-approval', '--note', '想跳过', '--change', id);
    assert.equal(early.status, 1);
    assert.match(early.text, /尚未进入待确认状态/);
    assert.equal(cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id).status, 0);
  } finally { await rmAll(root); }
});

test('确认理由写入账本，缺失时 L05 提示无法回溯', async () => {
  const root = await workspace();
  try {
    assert.equal(cli(root, 'start', 'demo', '--title', '示例').status, 0);
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'dispatch', 'task-0001', '--manual', '--change', id);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研\n范围已确认\n');
    await writeFile(path.join(root, ref, 'index.md'), '# 需求\n已有内容\n');
    assert.equal(cli(root, 'submit', 'task-0001', '--status', 'succeeded', '--summary', '范围已确认', '--change', id).status, 0);
    assert.equal(cli(root, 'review', 'task-0001', '--pass', '--note', '与结果一致', '--change', id).status, 0);

    const confirmed = cli(root, 'confirm', 'discovery-approval', '--note', '范围与验收已确认，排除批量导出', '--change', id);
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
    const checked = cli(root, 'check', '--change', id);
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
      'name: standard', 'nodes:',
      '  - id: discovery', '    name: 需求与现状调研', '    type: agent', '    dependsOn: []',
      '    sources:', '      - { kind: api, required: true, record: [tool, source, result] }',
      '  - id: discovery-approval', '    name: 需求确认', '    type: approval', '    dependsOn: [discovery]', '',
    ].join('\n'));
    assert.equal(cli(root, 'start', 'api', '--title', '接口调研').status, 0);
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '接口来源', '--change', id);
    cli(root, 'dispatch', 'task-0001', '--manual', '--change', id);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研\n调用了接口\n');
    assert.equal(cli(root, 'submit', 'task-0001', '--status', 'succeeded', '--summary', '完成', '--change', id).status, 0);
    assert.equal(cli(root, 'review', 'task-0001', '--pass', '--note', '通过', '--change', id).status, 0);

    const before = cli(root, 'check', '--change', id);
    assert.ok(before.json.findings.some(f => f.code === 'L12' && /缺少记录字段：tool、source、result/.test(f.message)), before.text);

    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研\n- tool: get_swagger\n- source: Apifox\n- result: 3 个接口\n');
    const after = cli(root, 'check', '--change', id);
    assert.ok(!after.json.findings.some(f => f.code === 'L12'), after.text);
  } finally { await rmAll(root); }
});

test('自报成功但产出缺失时阻塞，补齐后可恢复并完成审查', async () => {
  const root = await workspace();
  try {
    cli(root, 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'dispatch', 'task-0001', '--manual', '--change', id);
    const empty = cli(root, 'submit', 'task-0001', '--status', 'succeeded', '--summary', '做完了', '--change', id);
    assert.equal(empty.status, 1);
    assert.match(empty.text, /结果文件缺失|结果为空/);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研\n范围已确认\n');
    const resumed = cli(root, 'resume', 'task-0001', '--note', '已补写结果文件', '--change', id);
    assert.equal(resumed.status, 0, resumed.text);
    assert.equal(cli(root, 'submit', 'task-0001', '--status', 'succeeded', '--summary', '范围已确认', '--change', id).status, 0);
    const review = cli(root, 'review', 'task-0001', '--pass', '--note', '与结果文件一致', '--change', id);
    assert.equal(review.status, 0, review.text);
    const status = cli(root, 'status', '--change', id);
    assert.match(status.text, /需求确认\s+waiting/);
  } finally { await rmAll(root); }
});

test('子 Agent 不能自签 reviewed，返工保留迭代历史且结果文件不复用', async () => {
  const root = await workspace();
  try {
    cli(root, 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    const ref = path.join('docs', 'design', id);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'dispatch', 'task-0001', '--manual', '--change', id);
    await writeFile(path.join(root, ref, 'results', 'task-0001.md'), '# 调研 v1\n');
    cli(root, 'submit', 'task-0001', '--status', 'succeeded', '--summary', '产出 v1', '--change', id);
    const selfSigned = cli(root, 'review', 'task-0001', '--pass', '--note', '子 Agent 自审', '--actor', 'child', '--change', id);
    assert.equal(selfSigned.status, 1);
    assert.match(selfSigned.text, /只有主 Agent/);
    const rework = cli(root, 'review', 'task-0001', '--rework', '--note', '缺少验收标准', '--change', id);
    assert.equal(rework.status, 0, rework.text);
    assert.match(rework.json.reworkFile, /reworks\/task-0001-rework-1\.md$/);
    const applied = cli(root, 'rework', 'task-0001', '--change', id);
    assert.equal(applied.status, 0, applied.text);
    assert.notEqual(applied.json.resultFile, `docs/design/${id}/results/task-0001.md`);
    await writeFile(path.join(root, ref, 'results', 'task-0001-iter2.md'), '# 调研 v2\n含验收标准\n');
    cli(root, 'submit', 'task-0001', '--status', 'succeeded', '--summary', '产出 v2', '--change', id);
    const ledger = JSON.parse(await readFile(path.join(root, ref, 'tasks.json'), 'utf8'));
    const task = ledger.tasks.find(item => item.id === 'task-0001');
    assert.equal(task.attempt, 2);
    assert.equal(task.reworkCount, 1);
    assert.equal(task.iterations.length, 2);
    assert.equal(task.iterations[0].resultFile, `docs/design/${id}/results/task-0001.md`);
    assert.ok(task.iterations[0].reviewNote);
  } finally { await rmAll(root); }
});

test('适配器不可用时任务转 blocked，不会停在 running', async () => {
  const root = await workspace();
  try {
    cli(root, 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    const dispatched = cli(root, 'dispatch', 'task-0001', '--agent', 'nope', '--change', id);
    assert.equal(dispatched.status, 1);
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].status, 'blocked');
  } finally { await rmAll(root); }
});

test('派发执行者随当前宿主：DSH 环境用 dsh，VS Code 环境用 copilot，--agent 仍最高', async () => {
  const root = await workspace();
  try {
    cli(root, 'start', 'demo', '--title', '示例');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    // 任务登记 executor=copilot（agents.default），但 DSH 环境变量存在时应改用 dsh 适配器。
    // LM_SPEC_DSH_CLI 指向 node 本体：进程收到 CLI 参数立即报错退出，不会真正启动 DSH 会话；
    // 派发输出 executor=dsh、账本 sessionRef.kind=dsh-headless 证明宿主判定生效。
    const inDsh = cliEnv(root, { DSH_SHELL: '1', LM_SPEC_DSH_CLI: process.execPath }, 'dispatch', 'task-0001', '--change', id);
    assert.equal(inDsh.status, 0, inDsh.text);
    assert.equal(inDsh.json.executor, 'dsh');
    const ledger = JSON.parse(await readFile(path.join(root, 'docs', 'design', id, 'tasks.json'), 'utf8'));
    assert.equal(ledger.tasks[0].sessionRef.kind, 'dsh-headless');
    // 显式 --agent 覆盖宿主判定：新任务登记 executor=copilot，DSH 环境下显式指定 nope 应报未知类型而非选 dsh。
    cli(root, 'task', 'add', 'discovery', '--title', '调研2', '--id', 'task-0002', '--change', id);
    const explicit = cliEnv(root, { DSH_SHELL: '1' }, 'dispatch', 'task-0002', '--agent', 'nope', '--change', id);
    assert.equal(explicit.status, 1);
    assert.match(explicit.text, /未知的 Agent 类型/);
  } finally { await rmAll(root); }
});

test('内置流程的占位符全部可解析，产出路径按需求目录生成', async () => {
  const root = await workspace();
  try {
    cli(root, 'start', 'demo', '--title', '示例', '--flow', 'standard');
    const id = await changeId(root);
    const brief = path.join(root, 'docs', 'design', id, 'briefs');
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'dispatch', 'task-0001', '--manual', '--change', id);
    const content = await readFile(path.join(brief, 'task-0001.md'), 'utf8');
    assert.ok(!/\{[a-zA-Z_][\w]*\}/.test(content), `简报残留未解析占位符:\n${content}`);
    assert.match(content, new RegExp(`docs/design/${id}/results/task-0001\\.md`));
  } finally { await rmAll(root); }
});

test('front-end 流程可解析节点声明的技能与 MCP，并生成同名产出路径', async () => {
  const root = await workspace();
  try {
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 1', 'flows:', '  enabled: [standard, front-end]', '  default: standard',
      'output:', '  root: docs', '  features:', '    dir: features', '  changes:', '    dir: design',
      'agents:', '  default: copilot', '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\ninitialization:\n  skills: [brainstorming]\n  mcps: [yunxiao, figma, lm-swagger]\n');
    const synced = cli(root, 'sync', '--flow', 'front-end');
    assert.equal(synced.status, 0, synced.text);
    const teamConfig = await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8');
    assert.match(teamConfig, /skills:\s*\n\s*- brainstorming/);
    assert.match(teamConfig, /mcp:\s*\n\s*- server: yunxiao/);

    cli(root, 'start', 'page', '--title', '订单页', '--flow', 'front-end');
    const id = await changeId(root);
    cli(root, 'task', 'add', 'p1-discovery', '--title', '页面调研', '--change', id);
    const dispatched = cli(root, 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const brief = await readFile(path.join(root, 'docs', 'design', id, 'briefs', 'task-0001.md'), 'utf8');
    assert.ok(!/\{[a-zA-Z_][\w.]*\}/.test(brief), `页面简报残留占位符:\n${brief}`);
    assert.match(brief, /brainstorming/);
    assert.match(brief, /yunxiao\(可选\)/);
    assert.match(brief, new RegExp(`docs/design/${id}/index\\.md`));
  } finally { await rmAll(root); }
});

async function rmAll(root) { await cleanupWorkspace(root); }
