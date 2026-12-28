import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createCodexAdapter, createCopilotAdapter, createDshAdapter, detectHost } from '../src/adapters/index.ts';
import { launchCopilot, resolveCodeCommand } from '../src/adapters/copilot/launcher.ts';
import { launchCodex } from '../src/adapters/codex/launcher.ts';
import { DshJsonlSessionHook } from '../src/adapters/dsh/hooks/jsonl-session.ts';
import { defaultSpawn } from '../src/adapters/shared/process.ts';

test('Windows cmd 启动器拒绝包含换行和 shell 元字符的参数', () => {
  if (process.platform !== 'win32') return;
  assert.throws(() => defaultSpawn('fake-code.cmd', ['safe', 'unsafe\nargument'], process.cwd(), false), /参数含换行或/);
  assert.throws(() => defaultSpawn('fake-code.cmd', ['unsafe&argument'], process.cwd(), false), /参数含换行或/);
});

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

test('Copilot task start 使用独立 VS Code 窗口启动新 Agent 会话', async () => {
  const calls = [];
  const adapter = createCopilotAdapter({ command: 'code-test', launch: async request => {
    calls.push(request);
    return { pid: 123 };
  } });
  const result = await adapter.start({
    workspaceRoot: process.cwd(), prompt: '处理任务 task-1', files: [path.join(process.cwd(), 'task.md')],
  });
  assert.equal(result.status, 'started');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args.slice(0, 3), ['chat', '--mode', 'agent']);
  assert.ok(calls[0].args.includes('--new-window'));
  assert.ok(!calls[0].args.includes('--reuse-window'));
  assert.ok(calls[0].args.includes('处理任务 task-1'));
});

test('Copilot 可在独立窗口使用本机指定的 VS Code profile', async () => {
  const calls = [];
  const adapter = createCopilotAdapter({ profile: '前端开发', launch: async request => {
    calls.push(request);
    return { pid: 123 };
  } });
  const result = await adapter.start({ workspaceRoot: process.cwd(), prompt: '保持当前模型完成任务' });
  assert.equal(result.status, 'started');
  assert.deepEqual(calls[0].args.slice(0, 5), ['--profile', '前端开发', 'chat', '--mode', 'agent']);
  assert.ok(calls[0].args.includes('--new-window'));
});

test('Copilot CLI 已启动后立即以非零状态退出时报告启动失败', async () => {
  await assert.rejects(
    () => launchCopilot({
      command: process.execPath,
      args: ['-e', 'process.exit(7)'],
      workspaceRoot: process.cwd(),
    }),
    /退出码 7/,
  );
});

test('Codex CLI 启动握手失败或立即异常退出时不报告启动成功', async () => {
  await assert.rejects(
    () => launchCodex({ command: path.join(process.cwd(), 'missing-codex-cli'), args: [], workspaceRoot: process.cwd() }),
    /无法启动 Codex CLI|异常退出/,
  );
  await assert.rejects(
    () => launchCodex({ command: process.execPath, args: ['-e', 'process.exit(7)'], workspaceRoot: process.cwd() }),
    /异常退出.*7/,
  );
});

test('Copilot 返工不能确认原会话时阻塞且不启动新聊天', async () => {
  let calls = 0;
  const adapter = createCopilotAdapter({ launch: async () => { calls++; throw new Error('must not launch'); } });
  const result = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'copilot-chat', id: 'original', workspaceRoot: process.cwd() } });
  assert.equal(result.status, 'blocked');
  assert.equal(calls, 0);
  const withId = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'copilot-chat', id: 'chat-1', workspaceRoot: process.cwd() } });
  assert.equal(withId.status, 'blocked');
  assert.equal(calls, 0);
});

test('DSH 仅续接原工作区的独立 headless 会话', async () => {
  const calls = [];
  const adapter = createDshAdapter({ launch: async (request) => { calls.push(request); return { pid: 123, sessionId: Promise.resolve('session-123'), sessionWorkspaceRoot: Promise.resolve(request.workspaceRoot), finished: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }) }; } });
  const blocked = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', session: { kind: 'dsh-subagent', id: 'child', workspaceRoot: process.cwd() } });
  assert.equal(blocked.status, 'blocked');
  assert.equal(calls.length, 0);
  const started = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', runId: 'run-rework', session: { kind: 'dsh-headless', id: 'session-123', workspaceRoot: process.cwd() } });
  assert.equal(started.status, 'started');
  assert.equal(started.resumeVerified, true);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['--profile', 'headless', '--json', '--session-id', 'session-123', '-']);
  assert.match(calls[0].input, /返工/);
  assert.match(calls[0].input, /run-rework/);
});

test('DSH 未从 JSONL 握手事件确认原会话时阻塞并终止未确认进程', async () => {
  let terminated = 0;
  const adapter = createDshAdapter({ launch: async () => ({
    pid: 123,
    sessionId: Promise.resolve(undefined),
    finished: new Promise(() => {}),
    terminate: () => { terminated++; },
  }) });
  const result = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', runId: 'run-rework', session: { kind: 'dsh-headless', id: 'session-123', workspaceRoot: process.cwd() } });
  assert.equal(result.status, 'blocked');
  assert.equal(result.resumeVerified, undefined);
  assert.equal(terminated, 1);
});

test('DSH 回显工作区不匹配时阻塞续接并终止进程', async () => {
  let terminated = 0;
  const adapter = createDshAdapter({ launch: async () => ({
    pid: 123,
    sessionId: Promise.resolve('session-123'),
    sessionWorkspaceRoot: Promise.resolve(path.join(process.cwd(), 'other-workspace')),
    finished: new Promise(() => {}),
    terminate: () => { terminated++; },
  }) });
  const result = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工', runId: 'run-rework', session: { kind: 'dsh-headless', id: 'session-123', workspaceRoot: process.cwd() } });
  assert.equal(result.status, 'blocked');
  assert.match(result.reason, /工作区/);
  assert.equal(terminated, 1);
});

test('DSH JSONL 会话钩子处理分块事件并读取精确 ID 与 cwd', () => {
  const hook = new DshJsonlSessionHook();
  assert.equal(hook.push('{"type":"status","phase":"turn_start"}\n{"type":"ses'), undefined);
  assert.deepEqual(hook.push('sion","sessionId":"session-123","cwd":"D:/workspace"}\n'), {
    sessionId: 'session-123', workspaceRoot: 'D:/workspace',
  });
});

test('Codex 仅在 thread.started 回报相同 thread_id 时确认恢复', async () => {
  const calls = [];
  const adapter = createCodexAdapter({ launch: async (request) => {
    calls.push(request);
    return { pid: 321, sessionId: Promise.resolve('thread-expected'), finished: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }) };
  } });
  const started = await adapter.resume({ workspaceRoot: process.cwd(), prompt: '返工 run-42', runId: 'run-42', session: { kind: 'codex-exec', id: 'thread-expected', workspaceRoot: process.cwd() } });
  assert.equal(started.status, 'started');
  assert.equal(started.resumeVerified, true);
  assert.deepEqual(calls[0].args.slice(0, 3), ['exec', 'resume', '--json']);

  let terminated = 0;
  const mismatched = createCodexAdapter({ launch: async () => ({
    pid: 321,
    sessionId: Promise.resolve('thread-other'),
    finished: new Promise(() => {}),
    terminate: () => { terminated++; },
  }) });
  const blocked = await mismatched.resume({ workspaceRoot: process.cwd(), prompt: '返工', runId: 'run-rework', session: { kind: 'codex-exec', id: 'thread-expected', workspaceRoot: process.cwd() } });
  assert.equal(blocked.status, 'blocked');
  assert.equal(blocked.resumeVerified, undefined);
  assert.equal(terminated, 1);

  let launchCount = 0;
  const wrongWorkspace = createCodexAdapter({ launch: async () => { launchCount++; throw new Error('must not launch'); } });
  const workspaceBlocked = await wrongWorkspace.resume({
    workspaceRoot: path.join(process.cwd(), 'new-workspace'),
    prompt: '返工', runId: 'run-rework',
    session: { kind: 'codex-exec', id: 'thread-expected', workspaceRoot: process.cwd() },
  });
  assert.equal(workspaceBlocked.status, 'blocked');
  assert.equal(launchCount, 0);
});

test('Codex 子代理交接包传技能路径与 MCP 信息，不复制技能正文或启动嵌套 CLI', async () => {
  let launches = 0;
  const adapter = createCodexAdapter({ launch: async () => { launches++; throw new Error('不得启动嵌套 Codex'); } });
  const handoff = await adapter.prepareSubagentHandoff({
    workspaceRoot: 'D:/workspace', prompt: '执行任务并回写账本', taskId: 'task-1', designId: 'demo', runId: 'run-1',
    label: '实现计数器', brief: '简报全文', files: ['D:/workspace/brief.md'],
    resourceContext: {
      mcpMode: 'gateway', resources: [],
      skills: [{ name: 'test-driven-development', path: 'C:/skills/tdd/SKILL.md', content: '先写失败测试，再实现' }],
      mcps: [{ server: 'yunxiao', tools: ['get_work_item'], required: true, instructions: '查询任务资料' }],
      missingSkills: ['gitnexus'],
    },
  });
  assert.equal(handoff.status, 'handoff');
  assert.equal(handoff.tool, 'codex-native-subagent');
  assert.match(handoff.arguments.prompt, /C:\/skills\/tdd\/SKILL\.md/);
  assert.doesNotMatch(handoff.arguments.prompt, /先写失败测试，再实现/);
  assert.deepEqual(handoff.metadata.skills, [{ name: 'test-driven-development', path: 'C:/skills/tdd/SKILL.md' }]);
  assert.match(handoff.arguments.prompt, /yunxiao__get_work_item/);
  assert.match(handoff.instructions, /不要启动 codex exec/);
  assert.match(handoff.instructions, /gitnexus/);
  assert.equal(launches, 0);
});

test('DSH code-check 子代理交接使用原生 subagent 并保留主会话完成节点指令', async () => {
  const adapter = createDshAdapter();
  const handoff = await adapter.prepareSubagentHandoff({
    workspaceRoot: 'D:/workspace', prompt: '独立代码审查', nodeId: 'p5-review', designId: 'demo', runId: 'node-run-1',
    label: '代码审查', brief: '只审查，不修改代码', files: [],
    resourceContext: { mcpMode: 'local', resources: [], skills: [], mcps: [], missingSkills: [] },
  });
  assert.equal(handoff.tool, 'subagent');
  assert.equal(handoff.arguments.cwd, 'D:/workspace');
  assert.equal(handoff.arguments.description, '代码审查');
  assert.match(handoff.arguments.name, /^lm-spec-p5-review-/);
  assert.match(handoff.instructions, /node complete p5-review.*--run-id node-run-1/);
});

test('DSH 子代理交接和返工通知使用原生 subagent 与 send_message 工具', async () => {
  const adapter = createDshAdapter();
  const handoff = await adapter.prepareSubagentHandoff({
    workspaceRoot: 'D:/workspace', prompt: '执行任务并回写账本；执行 task checkpoint task-0001 --run-id run-1', taskId: 'task-0001', designId: 'demo', runId: 'run-1',
    label: '实现设置页', brief: '任务简报全文', files: ['D:/workspace/task.md'],
    resourceContext: { mcpMode: 'local', resources: [], skills: [], mcps: [], missingSkills: [] },
  });
  assert.equal(handoff.tool, 'subagent');
  assert.equal(handoff.arguments.cwd, 'D:/workspace');
  assert.equal(handoff.arguments.description, '实现设置页');
  assert.match(handoff.arguments.name, /^lm-spec-task-0001-/);
  assert.match(handoff.arguments.prompt, /task checkpoint task-0001/);
  assert.doesNotMatch(handoff.tool, /lm_spec_start_subagent/);

  assert.equal(typeof adapter.prepareSubagentMessage, 'function');
  const message = await adapter.prepareSubagentMessage({
    workspaceRoot: 'D:/workspace', session: { kind: 'dsh-subagent', id: 'lm-spec-task-0001-run-1', workspaceRoot: 'D:/workspace' },
    message: '收到返工 rework-1；请到安全检查点暂停。',
  });
  assert.equal(message.tool, 'send_message');
  assert.deepEqual(message.arguments, {
    agent: 'lm-spec-task-0001-run-1',
    message: '收到返工 rework-1；请到安全检查点暂停。',
  });
});

test('VS Code Copilot 子代理交接回退到 CLI 新窗口启动', async () => {
  const adapter = createCopilotAdapter();
  const handoff = await adapter.prepareSubagentHandoff({
    workspaceRoot: 'D:/workspace', prompt: '执行任务并读取返工检查点', taskId: 'task-0002', designId: 'demo', runId: 'run-2',
    label: '补全权限分支', brief: '任务简报全文', files: [],
    resourceContext: { mcpMode: 'local', resources: [], skills: [], mcps: [], missingSkills: [] },
  });
  assert.equal(handoff, null);

  const session = { kind: 'copilot-chat', id: 'agent-host-session://session/child-chat', workspaceRoot: 'D:/workspace' };
  const message = await adapter.prepareSubagentMessage({ workspaceRoot: 'D:/workspace', session,
    delivery: 'steer', message: '先到安全检查点暂停。' });
  assert.equal(message, null);
  const wrongWorkspace = await adapter.prepareSubagentMessage({ workspaceRoot: 'D:/other-workspace', session,
    delivery: 'steer', message: '不要跨工作区续接。' });
  assert.equal(wrongWorkspace, null);
});

test('宿主检测将 VS Code Agent 视为线索而非直接认定 Copilot', () => {
  assert.equal(detectHost({ VSCODE_AGENT: '1' }).host, 'vscode-agent');
  assert.equal(detectHost({ DSH_SHELL: '1', DSH_SESSION_ID: 'session-123' }).host, 'dsh');
  assert.equal(detectHost({}).host, 'unknown');
});

test('DSH permissionMode 经环境变量传给启动与续接，未配置不注入', async () => {
  const calls = [];
  const launch = async (request) => { calls.push(request); return { pid: 1, sessionId: Promise.resolve('s-1'), sessionWorkspaceRoot: Promise.resolve(request.workspaceRoot), finished: Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }) }; };
  const configured = createDshAdapter({ launch, permissionMode: 'danger-full-access' });
  await configured.start({ workspaceRoot: process.cwd(), prompt: '任务' });
  assert.deepEqual(calls[0].env, { DSH_PERMISSION_MODE: 'danger-full-access' });
  await configured.resume({ workspaceRoot: process.cwd(), prompt: '返工', runId: 'run-1', session: { kind: 'dsh-headless', id: 's-1', workspaceRoot: process.cwd() } });
  assert.deepEqual(calls[1].env, { DSH_PERMISSION_MODE: 'danger-full-access' });
  const plain = createDshAdapter({ launch });
  await plain.start({ workspaceRoot: process.cwd(), prompt: '任务' });
  assert.equal(calls[2].env, undefined);
});
