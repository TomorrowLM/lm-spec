import test from 'node:test';
import assert from 'node:assert/strict';
import { resumeOriginalSession } from '../dist/tasks/rework.js';

test('返工续接将原工作区、会话 ID 与本次 runId 交给适配器并核对回执', async () => {
  let request;
  const adapter = {
    resume: async value => {
      request = value;
      return {
        status: 'started', adapter: 'dsh', resumeVerified: true,
        session: { kind: 'dsh-headless', id: 'session-original', workspaceRoot: 'D:/repo' },
      };
    },
  };
  const result = await resumeOriginalSession(adapter, '返工要求', {
    kind: 'dsh-headless', sessionId: 'session-original', workspaceRoot: 'D:/repo',
  }, 'run-rework-2', 'D:/repo');

  assert.deepEqual(result, { confirmed: true });
  assert.equal(request.workspaceRoot, 'D:/repo');
  assert.equal(request.session.id, 'session-original');
  assert.equal(request.session.workspaceRoot, 'D:/repo');
  assert.equal(request.runId, 'run-rework-2');
});

test('返工续接没有原工作区时不调用适配器', async () => {
  let calls = 0;
  const adapter = { resume: async () => { calls++; throw new Error('must not call'); } };
  const result = await resumeOriginalSession(adapter, '返工要求', {
    kind: 'codex-exec', sessionId: 'thread-original',
  }, 'run-rework-2', 'D:/repo');
  assert.equal(result.confirmed, false);
  assert.match(result.reason, /没有记录工作区/);
  assert.equal(calls, 0);
});

test('返工续接拒绝与当前项目不一致的历史工作区，不调用适配器', async () => {
  let calls = 0;
  const adapter = { resume: async () => { calls++; throw new Error('must not call'); } };
  const result = await resumeOriginalSession(adapter, '返工要求', {
    kind: 'dsh-headless', sessionId: 'session-original', workspaceRoot: 'D:/repo-old',
  }, 'run-rework-2', 'D:/repo');

  assert.equal(result.confirmed, false);
  assert.match(result.reason, /与当前项目工作区 .*不一致/);
  assert.equal(calls, 0);
});
