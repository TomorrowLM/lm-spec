import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, writeFile, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { submitWithRunId, rememberRunId } from './helpers/run-id.mjs';

const bin = path.resolve('bin/lm-spec.js');

function cli(root, ...args) {
  args = submitWithRunId(root, args);
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8' });
  let json; try { json = JSON.parse(result.stdout); } catch { /* 文本 */ }
  rememberRunId(root, args, json);
  return { status: result.status, text: `${result.stdout}${result.stderr}`, json };
}

async function setup() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-light-'));
  await mkdir(path.join(root, '.spec'), { recursive: true });
  await writeFile(path.join(root, '.spec', 'config.yaml'), [
    'version: 1', 'flows:', '  enabled: [standard]', '  default: standard',
    'output:', '  root: docs', '  features:', '    dir: features', '  changes:', '    dir: design',
    'agents:', '  default: copilot', '',
  ].join('\n'));
  await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\n');
  return root;
}

const changeOf = async root => (await readdir(path.join(root, 'docs', 'design')))[0];

test('完整路径逐个确认，实现节点必须等方案确认', async () => {
  const root = await setup();
  try {
    const started = cli(root, 'task', 'start', 'big', '--title', '新增导出接口与权限', '--level', 'full');
    assert.equal(started.status, 0, started.text);
    assert.equal(started.json.level, 'full');
    const id = await changeOf(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    await writeFile(path.join(root, 'docs', 'design', id, 'results', 'task-0001.md'), '# 调研\n');
    cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '完成', '--change', id);
    cli(root, 'task', 'review', 'task-0001', '--pass', '--note', '通过', '--change', id);
    // 未确认方案前，实现节点不能建任务
    assert.match(cli(root, 'task', 'status', '--change', id).text, /方案和计划确认\s+pending/);
    assert.equal(cli(root, 'task', 'add', 'implementation', '--title', '编码', '--change', id).status, 1);
  } finally { await cleanupWorkspace(root); }
});

test('轻量路径合并为一次评审：先产出需求与方案，再一次确认，且不放宽实现节点闸门', async () => {
  const root = await setup();
  try {
    const started = cli(root, 'task', 'start', 'small', '--title', '修复文案与样式', '--level', 'lightweight');
    assert.equal(started.json.level, 'lightweight');
    const id = await changeOf(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    await writeFile(path.join(root, 'docs', 'design', id, 'results', 'task-0001.md'), '# 调研\n');
    cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '完成', '--change', id);
    cli(root, 'task', 'review', 'task-0001', '--pass', '--note', '通过', '--change', id);

    // 轻量路径下需求确认被延后，方案节点可先产出，两个确认点都还没到待确认
    const interim = cli(root, 'task', 'status', '--change', id);
    assert.match(interim.text, /技术方案与实施计划\s+ready/);
    assert.match(interim.text, /需求确认\s+pending/);

    cli(root, 'task', 'add', 'design-and-plan', '--title', '方案与计划', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0002', '--manual', '--change', id);
    await writeFile(path.join(root, 'docs', 'design', id, 'results', 'task-0002.md'), '# 方案\n');
    await writeFile(path.join(root, 'docs', 'design', id, 'index.md'), '# 计划\n');
    cli(root, 'task', 'submit', 'task-0002', '--status', 'succeeded', '--summary', '方案完成', '--change', id);
    cli(root, 'task', 'review', 'task-0002', '--pass', '--note', '通过', '--change', id);

    // 两份产出齐全后，两个确认点作为一组等待，只给一个确认动作
    const status = cli(root, 'task', 'status', '--change', id);
    assert.match(status.text, /需求确认\s+waiting/);
    assert.match(status.text, /方案和计划确认\s+waiting/);
    const next = cli(root, 'task', 'next', '--change', id);
    const confirmActions = next.json.nextActions.filter(action => action.startsWith('lm-spec task confirm'));
    assert.equal(confirmActions.length, 1, next.text);
    assert.match(confirmActions[0], /confirm discovery-approval,plan-approval/);

    const confirmed = cli(root, 'task', 'confirm', 'discovery-approval,plan-approval', '--note', '小改动，一次确认', '--change', id);
    assert.equal(confirmed.status, 0, confirmed.text);
    assert.match(confirmed.json.message, /需求确认、方案和计划确认/);
    assert.equal(cli(root, 'task', 'add', 'implementation', '--title', '编码', '--change', id).status, 0);
  } finally { await cleanupWorkspace(root); }
});

test('未显式指定级别时按 classify 关键词判定', async () => {
  const root = await setup();
  try {
    assert.equal(cli(root, 'task', 'start', 'api', '--title', '新增订单导出接口').json.level, 'full');
    await rm(path.join(root, 'docs', 'design'), { recursive: true, force: true });
    await mkdir(path.join(root, 'docs', 'design'), { recursive: true });
    assert.equal(cli(root, 'task', 'start', 'copy', '--title', '调整按钮文案').json.level, 'full');
    const entry = await readFile(path.join(root, 'docs', 'design', await changeOf(root), 'index.md'), 'utf8');
    assert.match(entry, /需求级别：full（未命中完整路径关键词，按 classify.default 走完整）/);
  } finally { await cleanupWorkspace(root); }
});
