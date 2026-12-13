import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCopilotAdapter, createDshAdapter, detectHost } from '../src/adapters/index.ts';
import { defaultCopilotLaunch, resolveCodeCommand } from '../src/adapters/process.ts';

test('Copilot CLI 环境变量可覆盖项目配置的 command', () => {
  const previousLmSpec = process.env.LM_SPEC_CODE_CLI;
  const previousCodeCli = process.env.CODE_CLI;
  try {
    process.env.LM_SPEC_CODE_CLI = 'lm-spec-code.exe';
    process.env.CODE_CLI = 'shared-code.exe';
    assert.equal(resolveCodeCommand('code'), 'lm-spec-code.exe');
    delete process.env.LM_SPEC_CODE_CLI;
    assert.equal(resolveCodeCommand('code'), 'shared-code.exe');
  } finally {
    if (previousLmSpec === undefined) delete process.env.LM_SPEC_CODE_CLI;
    else process.env.LM_SPEC_CODE_CLI = previousLmSpec;
    if (previousCodeCli === undefined) delete process.env.CODE_CLI;
    else process.env.CODE_CLI = previousCodeCli;
  }
});

test('Copilot CLI 已启动后立即以非零状态退出时报告启动失败', async () => {
  await assert.rejects(
    () => defaultCopilotLaunch({
      command: process.execPath,
      args: ['-e', 'process.exit(7)'],
      workspaceRoot: process.cwd(),
    }),
    /退出码 7/,
  );
});

test('Copilot 返工不能确认原会话时阻塞且不启动新聊天', async () => {
  let calls = 0;
  const adapter = createCopilotAdapter({ launch: async () => { calls++; throw new Error('must not launch'); } });
  const result = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'copilot-chat', id: 'original', workspaceRoot: process.cwd() } });
  assert.equal(result.status, 'blocked');
  assert.equal(calls, 0);
});

test('DSH 仅续接原工作区的独立 headless 会话', async () => {
  const calls = [];
  const adapter = createDshAdapter({ launch: async (request) => { calls.push(request); return { pid: 123, finished: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }) }; } });
  const blocked = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'dsh-subagent', id: 'child', workspaceRoot: process.cwd() } });
  assert.equal(blocked.status, 'blocked');
  assert.equal(calls.length, 0);
  const started = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'dsh-headless', id: 'session-123', workspaceRoot: process.cwd() } });
  assert.equal(started.status, 'started');
  assert.equal(started.resumeVerified, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--profile', 'headless', '--json', '--session-id', 'session-123', '-']);
  assert.equal(calls[0].input, '返工');
});

test('Copilot 只有实测启用续接且存在会话 ID 时才返回已核验结果', async () => {
  const calls = [];
  const adapter = createCopilotAdapter({
    supportsResume: true,
    launch: async (request) => { calls.push(request); },
  });
  const missingId = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'copilot-chat', workspaceRoot: process.cwd() } });
  assert.equal(missingId.status, 'blocked');
  assert.equal(calls.length, 0);
  const started = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'copilot-chat', id: 'chat-1', workspaceRoot: process.cwd() } });
  assert.equal(started.status, 'started');
  assert.equal(started.resumeVerified, true);
  assert.equal(calls.length, 1);
});

test('宿主检测将 VS Code Agent 视为线索而非直接认定 Copilot', () => {
  assert.equal(detectHost({ VSCODE_AGENT: '1' }).host, 'vscode-agent');
  assert.equal(detectHost({ DSH_SHELL: '1', DSH_SESSION_ID: 'session-123' }).host, 'dsh');
  assert.equal(detectHost({}).host, 'unknown');
});

test('DSH permissionMode 经环境变量传给启动与续接，未配置不注入', async () => {
  const calls = [];
  const launch = async (request) => { calls.push(request); return { pid: 1, finished: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }) }; };
  const configured = createDshAdapter({ launch, permissionMode: 'danger-full-access' });
  await configured.start({ workspaceRoot: process.cwd(), prompt: '任务' });
  assert.deepEqual(calls[0].env, { DSH_PERMISSION_MODE: 'danger-full-access' });
  await configured.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'dsh-headless', id: 's-1', workspaceRoot: process.cwd() } });
  assert.deepEqual(calls[1].env, { DSH_PERMISSION_MODE: 'danger-full-access' });
  const plain = createDshAdapter({ launch });
  await plain.start({ workspaceRoot: process.cwd(), prompt: '任务' });
  assert.equal(calls[2].env, undefined);
});
