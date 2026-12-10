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
  let json; try { json = JSON.parse(result.stdout); } catch { /* 文本输出 */ }
  rememberRunId(root, args, json);
  return { status: result.status, text: `${result.stdout}${result.stderr}`, json };
}

test('standard 全流程可走到 completed，check 通过', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-life-'));
  try {
    assert.equal(cli(root, 'init', '--flows', 'standard', '--default-flow', 'standard', '--features-mode', 'module', '--docs-root', 'docs').status, 0);
    assert.equal(cli(root, 'task', 'start', 'demo', '--title', '订单导出').status, 0);
    const id = (await readdir(path.join(root, 'docs', 'design')))[0];
    const changeDir = path.join(root, 'docs', 'design', id);
    await mkdir(path.join(changeDir, 'spec'), { recursive: true });

    async function completeAgent(nodeId, title, outputs) {
      const added = cli(root, 'task', 'add', nodeId, '--title', title);
      assert.equal(added.status, 0, `${nodeId} 建任务失败：${added.text}`);
      const taskId = added.json.message.match(/任务已登记：(\S+)/)[1];
      assert.equal(cli(root, 'task', 'dispatch', taskId, '--manual').status, 0);
      const shown = cli(root, 'task', 'show', taskId);
      const resultFile = path.join(root, ...shown.json.task.resultFile.split('/'));
      await mkdir(path.dirname(resultFile), { recursive: true });
      await writeFile(resultFile, `# ${title} 结果\n\n已完成。\n`, 'utf8');
      for (const relative of outputs) {
        const absolute = path.join(root, ...relative.split('/'));
        await mkdir(path.dirname(absolute), { recursive: true });
        await writeFile(absolute, `# ${title}\n\n实际产出。\n`, 'utf8');
      }
      assert.equal(cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', `${title} 完成`).status, 0);
      assert.equal(cli(root, 'task', 'review', taskId, '--pass', '--note', '通过').status, 0);
    }

    await completeAgent('discovery', '需求调研', [`docs/design/${id}/index.md`]);
    assert.equal(cli(root, 'task', 'confirm', 'discovery-approval', '--note', '范围已确认').status, 0);
    await completeAgent('design-and-plan', '方案与计划', [`docs/design/${id}/spec/implementation-plan.md`]);
    assert.equal(cli(root, 'task', 'confirm', 'plan-approval', '--note', '方案已确认').status, 0);
    await completeAgent('implementation', '编码实现', []);
    await completeAgent('verification', '验证与验收', []);
    await completeAgent('review', '主 Agent 审查', []);

    // doc 节点不派任务：确认写入功能说明后推进，且不被状态推导重置。
    assert.equal(cli(root, 'feature', 'preview', '--module', 'orders', '--content', '# 订单导出\n\n支持按条件导出。\n').status, 0);
    const applied = cli(root, 'feature', 'apply');
    assert.equal(applied.status, 0, applied.text);
    assert.deepEqual(applied.json.advancedNodes, ['feature-sync']);
    assert.match(cli(root, 'task', 'status').text, /功能说明同步\s+reviewed/);

    await completeAgent('delivery', '交付收尾', []);

    const checked = cli(root, 'task', 'check');
    assert.equal(checked.status, 0, checked.text);
    assert.equal(checked.json.passed, true);
    assert.equal(checked.json.flowStatus, 'completed');
    assert.deepEqual(checked.json.findings, []);
  } finally { await cleanupWorkspace(root); }
});

test('check 节点缺证据时 submit 拒绝，补齐后可完成；approval 与 doc 不能派任务', async () => {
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

    // 走到 p4-merge-check：check 节点可派任务，但必须留下 evidence。
    const steps = [
      ['p1-discovery', [`${ref}/index.md`], 'p1-approval'],
      ['p2-design', [`${ref}/spec/01-design.md`], 'p2-approval'],
      ['p3-split', [`${ref}/spec/implementation-plan.md`], 'p3-approval'],
      ['p4-implement', [], null],
    ];
    for (const [nodeId, outputs, approval] of steps) {
      const added = cli(root, 'task', 'add', nodeId, '--title', nodeId);
      assert.equal(added.status, 0, added.text);
      const taskId = added.json.message.match(/任务已登记：(\S+)/)[1];
      assert.equal(cli(root, 'task', 'dispatch', taskId, '--manual').status, 0);
      const shown = cli(root, 'task', 'show', taskId);
      const resultAbsolute = path.join(root, ...shown.json.task.resultFile.split('/'));
      await mkdir(path.dirname(resultAbsolute), { recursive: true });
      await writeFile(resultAbsolute, `# ${nodeId}\n\n完成。\n`, 'utf8');
      for (const relative of outputs) {
        const absolute = path.join(root, ...relative.split('/'));
        await mkdir(path.dirname(absolute), { recursive: true });
        await writeFile(absolute, `# ${nodeId}\n\n产出。\n`, 'utf8');
      }
      assert.equal(cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', '完成').status, 0);
      assert.equal(cli(root, 'task', 'review', taskId, '--pass', '--note', '通过').status, 0);
      if (approval) assert.equal(cli(root, 'task', 'confirm', approval, '--note', '确认').status, 0);
    }

    const added = cli(root, 'task', 'add', 'p4-merge-check', '--title', '合流门禁');
    assert.equal(added.status, 0, `check 节点应可派任务：${added.text}`);
    const taskId = added.json.message.match(/任务已登记：(\S+)/)[1];
    assert.equal(cli(root, 'task', 'dispatch', taskId, '--manual').status, 0);
    const shown = cli(root, 'task', 'show', taskId);
    const resultAbsolute = path.join(root, ...shown.json.task.resultFile.split('/'));
    await mkdir(path.dirname(resultAbsolute), { recursive: true });
    await writeFile(resultAbsolute, '# 合流结果\n\n命令均已执行。\n', 'utf8');

    const missing = cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', '检查完成');
    assert.equal(missing.status, 1, '缺证据文件时应拒绝');
    assert.match(missing.text, /p4-merge-check\.md/);

    const evidence = path.join(root, ...`${ref}/evidence/p4-merge-check.md`.split('/'));
    await mkdir(path.dirname(evidence), { recursive: true });
    await writeFile(evidence, '# 合流证据\n\ntypecheck / lint / build 均通过。\n', 'utf8');
    // 上一次 submit 失败已把任务记为 blocked，补齐证据后先 resume 再回写。
    assert.equal(cli(root, 'task', 'resume', taskId, '--note', '已补齐合流证据').status, 0);
    const submitted = cli(root, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', '检查完成');
    assert.equal(submitted.status, 0, submitted.text);
    assert.equal(cli(root, 'task', 'review', taskId, '--pass', '--note', '证据齐全').status, 0);
    assert.match(cli(root, 'task', 'status').text, /Phase4 合流门禁\s+reviewed/);
  } finally { await cleanupWorkspace(root); }
});
