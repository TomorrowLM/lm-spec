import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appendTaskRework } from '../dist/tasks/record-rework.js';

test('任务文档替换失败时保留原文并清理临时文件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-rework-write-'));
  const taskFile = path.join(root, 'tasks', 'task-1.md');
  const original = '# 实现任务\n原始要求\n';
  let temporary;
  try {
    await mkdir(path.dirname(taskFile), { recursive: true });
    await writeFile(taskFile, original, 'utf8');
    await assert.rejects(appendTaskRework(root, { id: 'task-1', task: 'tasks/task-1.md' }, 'rework-1', 1, '- 用户要求：修复错误', {
      writeFile: async (file, content, options) => {
        temporary = file;
        await writeFile(file, content, options);
      },
      rename: async () => { throw new Error('模拟替换失败'); },
      rm,
    }), /模拟替换失败/);
    assert.equal(await readFile(taskFile, 'utf8'), original);
    assert.ok(temporary);
    await assert.rejects(readFile(temporary, 'utf8'), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
