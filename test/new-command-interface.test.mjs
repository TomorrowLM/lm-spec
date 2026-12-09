import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

test('新命令入口展示 update、view 与 task 帮助', () => {
  const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
  for (const name of ['update', 'view', 'task']) {
    const result = spawnSync(process.execPath, [bin, name, '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`lm-spec ${name}`));
  }
});
