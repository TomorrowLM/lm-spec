import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('新命令入口展示 setup、upgrade、view 与 task 帮助；update 已移除', () => {
  const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
  for (const name of ['setup', 'upgrade', 'view', 'task']) {
    const result = spawnSync(process.execPath, [bin, name, '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`lm-spec ${name}`));
  }
  const removed = spawnSync(process.execPath, [bin, 'update', '--help'], { encoding: 'utf8' });
  assert.notEqual(removed.status, 0);
  assert.match(removed.stderr, /未知命令|unknown command/i);
});
