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
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      APPDATA: path.join(root, 'appdata'),
      LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills'),
    },
  });
  let json;
  try {
    json = JSON.parse(result.stdout);
  } catch {
    /* text output */
  }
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
    assert.equal(
      cli(root, 'init', '--flows', 'standard', '--default-flow', 'standard', '--docs-root', 'docs').status,
      0
    );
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
    assert.equal(
      cli(root, 'node', 'input', 'implementation', '--answers-json', '{"defaultExecution":"inline"}').status,
      0
    );

    const added = cli(root, 'task', 'add', 'implementation', '--title', '订单导出实现');
    assert.equal(added.status, 0, added.text);
    const taskId = added.json.message.match(/任务已登记：([^\s]+)/)[1];
    const dispatched = cli(root, 'task', 'dispatch', taskId);
    assert.equal(dispatched.status, 0, dispatched.text);
    assert.match(dispatched.text, /已标记为内联执行/);
    const shown = cli(root, 'task', 'show', taskId);
    await writeOutput(root, shown.json.task.resultFile);
    assert.equal(cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', '实现完成').status, 0);
    assert.equal(cli(root, 'task', 'review', taskId, '--pass', '--note', '通过').status, 0);

    const reviewRun = cli(root, 'node', 'start', 'review');
    assert.equal(reviewRun.status, 0, reviewRun.text);
    assert.equal(cli(root, 'node', 'complete', 'review', '--run-id', reviewRun.json.runId, '--result-json', '{"status":"passed"}').status, 0);
    await writeOutput(root, `${ref}/evidence/verification.md`, '# 验收证据\n检查通过。\n');
    assert.equal(
      cli(root, 'node', 'input', 'verification', '--answers-json', '{"validationMode":"manual"}').status,
      0
    );
    assert.equal(cli(root, 'node', 'complete', 'verification', '--result-json', '{"status":"passed"}').status, 0);
    assert.equal(
      cli(root, 'node', 'input', 'verification-approval', '--answers-json', '{"decision":"accept"}').status,
      0
    );
    const guidePreview = cli(
      root,
      'guide',
      'preview',
      '--target',
      'README.md',
      '--content',
      '# 项目能力地图\n\n- [订单导出](capabilities/orders-export.md)\n'
    );
    assert.equal(guidePreview.status, 0, guidePreview.text);
    assert.equal(cli(root, 'guide', 'apply').status, 1);
    assert.equal(cli(root, 'task', 'confirm', 'guide-approval', '--note', '允许写入').status, 0);
    const applied = cli(root, 'guide', 'apply');
    assert.equal(applied.status, 0, applied.text);
    assert.deepEqual(applied.json.advancedNodes, ['feature-sync']);
    assert.equal(cli(root, 'node', 'complete', 'delivery').status, 0);

    assert.equal(cli(root, 'task', 'confirm', 'delivery-approval', '--note', '同意交付').status, 0);
    const checked = cli(root, 'task', 'check');
    assert.equal(checked.status, 0, checked.text);
    assert.equal(checked.json.passed, true);
    assert.equal(checked.json.flowStatus, 'completed');
    assert.deepEqual(checked.json.findings, []);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('front-end 条件资源、补充验证、指定任务返工与重新交付', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-check-'));
  try {
    assert.equal(
      cli(root, 'init', '--flows', 'front-end', '--default-flow', 'front-end', '--docs-root', 'docs').status,
      0
    );
    await writeOutput(root, '.spec/user.yaml', 'version: 2\nresources: {skills: [test-driven-development]}\n');
    assert.equal(cli(root, 'task', 'start', 'page', '--title', '订单页').status, 0);
    const id = (await readdir(path.join(root, 'docs', 'design')))[0];
    const ref = `docs/design/${id}`;
    const denied = cli(root, 'task', 'add', 'p1-approval', '--title', '不该建');
    assert.equal(denied.status, 1);
    assert.match(denied.text, /不能登记任务/);
    const deniedDoc = cli(root, 'task', 'add', 'p6-feature-sync', '--title', '不该建');
    assert.equal(deniedDoc.status, 1);
    assert.match(deniedDoc.text, /类型为 action.*任务只能归属于 agent 节点/);

    const run = (...args) => {
      const out = cli(root, ...args);
      assert.equal(out.status, 0, args.join(' ') + ' ' + out.text);
      return out.json;
    };
    const input = (node, a) => run('node', 'input', node, '--answers-json', JSON.stringify(a));
    const finish = (node, r = { status: 'passed' }) => {
      if (node === 'p5-review') {
        const started = run('node', 'start', node);
        return run('node', 'complete', node, '--run-id', started.runId, '--result-json', JSON.stringify(r));
      }
      return run('node', 'complete', node, '--result-json', JSON.stringify(r));
    };
    input('p1-discovery', { resources: ['none'] });
    const discovery = cli(root, 'node', 'complete', 'p1-discovery');
    assert.equal(discovery.status, 0, discovery.text);
    assert.equal(cli(root, 'task', 'confirm', 'p1-approval', '--note', '范围确认').status, 0);
    input('p2-summary', { resources: ['none'] });
    assert.equal(cli(root, 'node', 'complete', 'p2-summary').status, 0);
    assert.equal(cli(root, 'task', 'confirm', 'p2-approval', '--note', '技术要点确认').status, 0);
    await writeOutput(root, `${ref}/index.md`, '# 订单页技术方案\n方案已确认。\n');
    assert.equal(cli(root, 'node', 'complete', 'p2-document').status, 0);
    const added = cli(root, 'task', 'add', 'p3-split', '--title', '订单页实现', '--mode', 'inline');
    assert.equal(added.status, 0, added.text);
    const taskId = added.json.message.match(/任务已登记：([^\s]+)/)[1];
    assert.equal(cli(root, 'node', 'complete', 'p3-split').status, 0);
    input('p4-implement', { resources: ['skill:test-driven-development'], defaultExecution: 'subagent' });
    const dispatched = cli(root, 'task', 'dispatch', taskId);
    assert.equal(dispatched.status, 0, dispatched.text);
    const shown = cli(root, 'task', 'show', taskId);
    await writeOutput(root, shown.json.task.resultFile);
    assert.equal(cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', '实现完成').status, 0);
    assert.equal(cli(root, 'task', 'review', taskId, '--pass', '--note', '通过').status, 0);

    const review = async () => {
      finish('p5-review');
    };
    const verify = async (round) => {
      input('p5-verify', { validationMode: 'manual', visualVerification: false });
      await writeOutput(root, ref + '/evidence/p5-verify.md', '# Verify ' + round);
      finish('p5-verify');
    };
    await review();
    input('p5-verify', { validationMode: 'automatic', visualVerification: false });
    await writeOutput(root, ref + '/evidence/p5-verify.md');
    const unavailable = cli(root, 'node', 'complete', 'p5-verify', '--result-json', '{"status":"passed"}');
    assert.match(unavailable.text, /browser-verification/);
    await verify(1);
    assert.equal(cli(root, 'task', 'confirm', 'p5-approval', '--note', '禁止绕过').status, 1);
    input('p5-approval', { decision: 'supplement', reason: '补测空数据' });
    assert.match(cli(root, 'node', 'prompt', 'p5-verify').text, /补测空数据/);
    input('p5-verify', { validationMode: 'manual', visualVerification: false });
    const stale = cli(root, 'node', 'complete', 'p5-verify', '--result-json', '{"status":"passed"}');
    assert.match(stale.text, /本轮证据/);
    await verify(2);
    input('p5-approval', { decision: 'rework' });
    assert.match(cli(root, 'node', 'prompt', 'p5-approval').text, /task-0001/);
    input('p5-approval', { decision: 'rework', tasks: [taskId], reason: '修复空状态' });
    const rework = run('task', 'rework', taskId);
    assert.equal(rework.taskFile, `${ref}/tasks/${taskId}.md`);
    assert.equal(rework.reworkId, 'rework-1');
    assert.notEqual(rework.runId, dispatched.json.runId);
    assert.equal(cli(root, 'node', 'prompt', 'p5-verify').status, 1);
    await writeOutput(root, shown.json.task.resultFile, '# 已修复空状态');
    run('task', 'submit', taskId, '--run-id', rework.runId, '--status', 'succeeded', '--summary', '已修复');
    run('task', 'review', taskId, '--pass', '--note', '已通过');
    await review();
    await verify(3);
    input('p5-approval', { decision: 'accept' });
    run('guide', 'preview', '--target', 'README.md', '--content', '# 订单页面');
    input('p6-guide-approval', { confirmed: true });
    run('guide', 'apply', '--design', id);
    input('p6-delivery', { confirmed: true });
    assert.equal(run('task', 'check').flowStatus, 'completed');
  } finally {
    await cleanupWorkspace(root);
  }
});

test('bugfix 真实 CLI 单 Bug 文档、失败返工、阻塞恢复和部分验收', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-fix-'));
  const run = (...args) => {
    const out = cli(root, ...args);
    assert.equal(out.status, 0, args.join(' ') + ' ' + out.text);
    return out.json;
  };
  const answer = (id, a) => run('node', 'input', id, '--answers-json', JSON.stringify(a));
  const complete = (id, result) => {
    if (id === 'fix-review') {
      const started = run('node', 'start', id);
      return run('node', 'complete', id, '--run-id', started.runId, '--result-json', JSON.stringify(result));
    }
    return run('node', 'complete', id, '--result-json', JSON.stringify(result));
  };
  try {
    run('init', '--flows', 'bugfix', '--default-flow', 'bugfix', '--docs-root', 'docs');
    run('task', 'start', 'demo', '--title', '空状态错误');
    assert.match(cli(root, 'node', 'prompt', 'bug-analysis').text, /必要资源缺失/);
    // 模拟已登记的本机资源，不联网连接云效。
    await writeOutput(
      root,
      '.spec/user.yaml',
      'version: 2\nresources: {skills: [gitnexus, test-driven-development], mcps: [yunxiao]}\nflowResources: {bugfix: {nodes: {bug-analysis: {skills: [gitnexus], mcp: [yunxiao]}, fix-implementation: {skills: [test-driven-development]}}}}\n'
    );
    answer('bug-analysis', { resources: ['all'] });
    assert.equal(cli(root, 'node', 'complete', 'bug-analysis').status, 1);
    answer('bug-analysis', { workItemIds: '123' });
    const bug = run('bug', 'add', '--source-id', '123', '--title', '空状态错误').bug;
    await writeOutput(root, bug.file, '# 复现空状态错误与根因');
    run('node', 'complete', 'bug-analysis');
    answer('bug-approval', { confirmed: true });
    run('task', 'add', 'fix-split', '--title', '修复空状态', '--bugs', bug.id, '--mode', 'inline');
    run('node', 'complete', 'fix-split');
    answer('fix-implementation', { resources: ['skill:test-driven-development'], defaultExecution: 'inline' });
    const id = 'task-0001';
    const task = run('task', 'show', id).task;
    const commit = (command, content) => {
      const { runId } = run('task', command, id);
      return writeOutput(root, task.resultFile, content).then(() => {
        run('task', 'submit', id, '--run-id', runId, '--status', 'succeeded', '--summary', content);
        run('task', 'review', id, '--pass', '--note', '审核通过');
      });
    };
    await commit('dispatch', '首次修复');
    assert.equal(cli(root, 'node', 'complete', 'fix-review').status, 1);
    assert.equal(
      cli(root, 'node', 'complete', 'fix-review', '--result-json', '{"status":"failed","reason":"无任务"}').status,
      1
    );
    complete('fix-review', { status: 'failed', tasks: [id], reason: '空数组未覆盖' });
    await commit('rework', '覆盖空数组');
    assert.equal(complete('fix-review', { status: 'blocked', reason: '等待补齐复现环境' }).status, 'blocked');
    answer('fix-review', {});
    complete('fix-review', { status: 'passed' });
    answer('fix-validation', { validationMode: 'manual' });
    assert.equal(complete('fix-validation', { status: 'blocked', reason: '等待人工验证' }).status, 'blocked');
    assert.equal(cli(root, 'node', 'prompt', 'fix-approval').status, 1);
    answer('fix-validation', {});
    await writeOutput(root, bug.file, '# 复现空状态错误与根因\n人工回归已通过，未测其他浏览器');
    complete('fix-validation', { status: 'partial', reason: '未测其他浏览器' });
    answer('fix-approval', { decision: 'accept' });
    answer('fix-delivery', { confirmed: true });
    assert.equal(run('task', 'check').flowStatus, 'completed');
  } finally {
    await cleanupWorkspace(root);
  }
});
