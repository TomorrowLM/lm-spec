import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { applyGuide, previewGuide } from '../dist/documents/guide/index.js';

async function createProject() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-guide-'));
  await mkdir(path.join(root, '.spec'), { recursive: true });
  await writeFile(path.join(root, '.spec', 'config.yaml'), [
    'version: 2',
    'flows:',
    '  enabled: [standard]',
    '  default: standard',
  ].join('\n') + '\n');
  await writeFile(path.join(root, '.spec', 'project.yaml'), [
    'version: 1',
    'output:',
    '  root: docs',
    '  guide:',
    '    dir: guide',
  ].join('\n') + '\n');
  return root;
}

test('guide preview uses output.guide and refuses stale updates', async () => {
  const root = await createProject();
  try {
    const preview = await previewGuide(root, { target: 'capabilities/orders-detail.md', content: '# 订单详情\n' });
    assert.equal(preview.target, 'docs/guide/capabilities/orders-detail.md');
    await assert.rejects(() => applyGuide(root, preview, false), /确认/);
    await applyGuide(root, preview, true);
    const target = path.join(root, ...preview.target.split('/'));
    assert.equal(await readFile(target, 'utf8'), '# 订单详情\n');

    const stale = await previewGuide(root, { target: 'capabilities/orders-detail.md', content: '# 更新\n' });
    await writeFile(target, '# 用户修改\n');
    await assert.rejects(() => applyGuide(root, stale, true), /变化|重新预览/);
    assert.equal(await readFile(target, 'utf8'), '# 用户修改\n');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('guide preview rejects paths outside the configured guide directory', async () => {
  const root = await createProject();
  try {
    await assert.rejects(() => previewGuide(root, { target: '../outside.md', content: '# x\n' }), /路径|范围/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
