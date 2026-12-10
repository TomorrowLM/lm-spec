import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyFeature, previewFeature } from '../dist/documents/features/index.js';

test('feature preview follows the selected mode and refuses stale updates', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-features-'));
  try {
    await mkdir(path.join(root, '.spec'));
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'output:\n  root: docs\n  features:\n    dir: features\n');
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: page\n');
    const preview = await previewFeature(root, { pagePath: 'orders/detail', content: '# 订单详情\n' });
    assert.equal(preview.target, 'docs/features/orders/detail/index.md');
    await assert.rejects(() => applyFeature(root, preview, false), /确认/);
    await applyFeature(root, preview, true);
    const target = path.join(root, preview.target);
    assert.equal(await readFile(target, 'utf8'), '# 订单详情\n');
    const stale = await previewFeature(root, { pagePath: 'orders/detail', content: '# 更新\n' });
    await writeFile(target, '# 用户修改\n');
    await assert.rejects(() => applyFeature(root, stale, true), /变化|重新预览/);
    assert.equal(await readFile(target, 'utf8'), '# 用户修改\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('module mode rejects paths outside the configured feature directory', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-features-'));
  try {
    await mkdir(path.join(root, '.spec'));
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'output:\n  root: docs\n  features:\n    dir: features\n');
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: module\n');
    await assert.rejects(() => previewFeature(root, { module: '../outside', feature: 'x', content: '# x' }), /路径|范围/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
