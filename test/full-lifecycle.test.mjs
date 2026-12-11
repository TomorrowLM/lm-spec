import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { submitWithRunId, rememberRunId } from './helpers/run-id.mjs';

const bin = path.resolve('bin/lm-spec.js');
function cli(root, ...args) {
  args = submitWithRunId(root, args);
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8', env: { ...process.env, APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills') } });
  let json; try { json = JSON.parse(result.stdout); } catch { /* text output */ }
  rememberRunId(root, args, json);
  return { status: result.status, text: `${result.stdout}${result.stderr}`, json };
}
async function writeOutput(root, relative, content = '# 实际产出\n\n已完成。\n') {
  const absolute = path.join(root, ...relative.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content, 'utf8');
}

test('standard 全流程可走到 completed，check 通过', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-life-'));
  try {
    assert.equal(cli(root, 'init', '--flows', 'standard', '--default-flow', 'standard', '--features-mode', 'module', '--docs-root', 'docs').status, 0);
    assert.equal(cli(root, 'task', 'start', 'demo', '--title', '订单导出').status, 0);
    const id = (await readdir(path.join(root, 'docs', 'design')))[0];
    const ref = `docs/design/${id}`;
    await writeOutput(root, `${ref}/index.md`, '# 需求\n范围已确认\n');
    const discovery = cli(root, 'node', 'complete', 'discovery');
    assert.equal(discovery.status, 0, discovery.text);
    assert.equal(cli(root, 'task', 'confirm', 'discovery-approval', '--note', '范围已确认').status, 0);
    await writeOutput(root, `${ref}/index.md`, '# 订单导出\n需求与技术方案已确认。\n');
    assert.equal(cli(root, 'node', 'complete', 'design-and-plan').status, 0);
    assert.equal(cli(root, 'task', 'confirm', 'plan-approval', '--note', '方案已确认').status, 0);

    const added = cli(root, 'task', 'add', 'implementation', '--title', '订单导出实现');
    assert.equal(added.status, 0, added.text);
    const taskId = added.json.message.match(/任务已登记：([^\s]+)/)[1];
    assert.equal(cli(root, 'task', 'dispatch', taskId, '--manual').status, 0);
    const shown = cli(root, 'task', 'show', taskId);
    await writeOutput(root, shown.json.task.resultFile);
    assert.equal(cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', '实现完成').status, 0);
    assert.equal(cli(root, 'task', 'review', taskId, '--pass', '--note', '通过').status, 0);

    await writeOutput(root, `${ref}/evidence/verification.md`, '# 验收证据\n检查通过。\n');
    assert.equal(cli(root, 'node', 'complete', 'verification').status, 0);
    await writeOutput(root, `${ref}/evidence/review.md`, '# 审查证据\n通过。\n');
    assert.equal(cli(root, 'node', 'complete', 'review').status, 0);
    const featurePreview = cli(root, 'feature', 'preview', '--module', 'orders', '--content', '# 订单导出\n\n支持按条件导出。\n');
    assert.equal(featurePreview.status, 0, featurePreview.text);
    const applied = cli(root, 'feature', 'apply');
    assert.equal(applied.status, 0, applied.text);
    assert.deepEqual(applied.json.advancedNodes, ['feature-sync']);
    assert.equal(cli(root, 'node', 'complete', 'delivery').status, 0);

    const checked = cli(root, 'task', 'check');
    assert.equal(checked.status, 0, checked.text);
    assert.equal(checked.json.passed, true);
    assert.equal(checked.json.flowStatus, 'completed');
    assert.deepEqual(checked.json.findings, []);
  } finally { await cleanupWorkspace(root); }
});

test('check 节点要写证据并完成；approval 与 doc 使用专用命令', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-check-'));
  try {
    assert.equal(cli(root, 'init', '--flows', 'front-end', '--default-flow', 'front-end', '--features-mode', 'page', '--docs-root', 'docs').status, 0);
    assert.equal(cli(root, 'task', 'start', 'page', '--title', '订单页').status, 0);
    const id = (await readdir(path.join(root, 'docs', 'design')))[0];
    const ref = `docs/design/${id}`;
    const denied = cli(root, 'task', 'add', 'p1-approval', '--title', '不该建');
    assert.equal(denied.status, 1);
    assert.match(denied.text, /confirm/);
    const deniedDoc = cli(root, 'task', 'add', 'p6-feature-sync', '--title', '不该建');
    assert.equal(deniedDoc.status, 1);
    assert.match(deniedDoc.text, /feature/);

    const discovery = cli(root, 'node', 'complete', 'p1-discovery');
    assert.equal(discovery.status, 0, discovery.text);
    assert.equal(cli(root, 'task', 'confirm', 'p1-approval', '--note', '范围确认').status, 0);
    assert.equal(cli(root, 'node', 'complete', 'p2-summary').status, 0);
    assert.equal(cli(root, 'task', 'confirm', 'p2-approval', '--note', '技术要点确认').status, 0);
    await writeOutput(root, `${ref}/index.md`, '# 订单页技术方案\n方案已确认。\n');
    assert.equal(cli(root, 'node', 'complete', 'p2-document').status, 0);
    const added = cli(root, 'task', 'add', 'p3-split', '--title', '订单页实现', '--mode', 'inline');
    assert.equal(added.status, 0, added.text);
    const taskId = added.json.message.match(/任务已登记：([^\s]+)/)[1];
    await writeOutput(root, `${ref}/spec/implementation-plan.md`, '# 实施计划\n任务已拆分。\n');
    assert.equal(cli(root, 'node', 'complete', 'p3-split').status, 0);
    const dispatched = cli(root, 'task', 'dispatch', taskId, '--manual');
    assert.equal(dispatched.status, 0, dispatched.text);
    const shown = cli(root, 'task', 'show', taskId);
    await writeOutput(root, shown.json.task.resultFile);
    assert.equal(cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', '实现完成').status, 0);
    assert.equal(cli(root, 'task', 'review', taskId, '--pass', '--note', '通过').status, 0);

    const evidence = `${ref}/evidence/p4-merge-check.md`;
    const missing = cli(root, 'node', 'complete', 'p4-merge-check');
    assert.equal(missing.status, 1, '缺少检查证据时应拒绝');
    await writeOutput(root, evidence, '# 合流证据\n\ntypecheck / lint / build 已通过。\n');
    assert.equal(cli(root, 'node', 'complete', 'p4-merge-check').status, 0);
    await writeOutput(root, `${ref}/evidence/p5-verify.md`);
    assert.equal(cli(root, 'node', 'complete', 'p5-verify').status, 0);
    await writeOutput(root, `${ref}/evidence/p5-review.md`);
    assert.equal(cli(root, 'node', 'complete', 'p5-review').status, 0);
    assert.equal(cli(root, 'task', 'confirm', 'p5-approval', '--note', '验收与审查通过').status, 0);
    assert.match(cli(root, 'task', 'status').text, /Phase4 合流门禁\s+completed|Phase4 合流门禁\s+reviewed/);
  } finally { await cleanupWorkspace(root); }
});
