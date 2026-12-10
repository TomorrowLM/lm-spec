import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

let runtime;
try { runtime = await import('../dist/runtime/index.js'); }
catch (error) { if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error; runtime = {}; }

test('a workspace runtime serializes concurrent ledger operations and refuses another owner', async () => {
  assert.equal(typeof runtime.startRuntime, 'function', 'runtime must expose startRuntime');
  assert.equal(typeof runtime.requestRuntime, 'function', 'runtime must expose requestRuntime');
  const workspace = await mkdtemp(join(tmpdir(), 'lm-spec-ipc-'));
  let server;
  try {
    server = await runtime.startRuntime(workspace);
    await assert.rejects(() => runtime.startRuntime(workspace), /lock|运行进程/i);
    await runtime.requestRuntime(workspace, 'docs/change/tasks.json', { type: 'initialize', changeId: 'change', flow: 'standard', nodes: [] });
    await Promise.all(Array.from({ length: 12 }, (_, index) => runtime.requestRuntime(workspace, 'docs/change/tasks.json', {
      type: 'addTask', task: { id: `task-${index}`, nodeId: 'implement', title: `Task ${index}`, dependsOn: [], executor: 'dsh', resultFile: `results/task-${index}.md` },
    })));
    const ledger = await runtime.requestRuntime(workspace, 'docs/change/tasks.json', { type: 'status' });
    assert.equal(ledger.tasks.length, 12);
    assert.equal(ledger.revision, 12);
  } finally {
    if (server) await server.close();
    await rm(workspace, { recursive: true, force: true });
  }
});

test('运行进程被强杀后，残留 lock 不会永久阻塞后续命令', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'lm-spec-stale-'));
  const serverEntry = join(process.cwd(), 'dist', 'runtime', 'server.js');
  const child = spawn(process.execPath, [serverEntry, workspace], { stdio: 'ignore', windowsHide: true });
  try {
    // 等子进程真正开始监听，确认 lock 由它建立。
    for (let attempt = 0; attempt < 60 && !(await runtime.endpointListening(await runtime.runtimeEndpoint(workspace), 200)); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(await runtime.endpointListening(await runtime.runtimeEndpoint(workspace), 500), true, '运行进程应已监听');
    child.kill('SIGKILL');
    await new Promise(resolve => child.once('exit', resolve));

    // lock 文件仍在，但已无人监听，必须能自动回收并重启。
    const restarted = await runtime.startRuntime(workspace);
    await runtime.requestRuntime(workspace, 'docs/change/tasks.json', { type: 'initialize', changeId: 'c', flow: 'standard', nodes: [] });
    const ledger = await runtime.requestRuntime(workspace, 'docs/change/tasks.json', { type: 'status' });
    assert.equal(ledger.designId, 'c');
    await restarted.close();
  } finally {
    child.kill('SIGKILL');
    await rm(workspace, { recursive: true, force: true });
  }
});

test('按需启动的运行进程连续空闲后自行退出并释放 lock', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'lm-spec-idle-'));
  const serverEntry = join(process.cwd(), 'dist', 'runtime', 'server.js');
  const child = spawn(process.execPath, [serverEntry, workspace, '300'], { stdio: 'pipe', windowsHide: true });
  const endpoint = await runtime.runtimeEndpoint(workspace);
  try {
    for (let attempt = 0; attempt < 60 && !(await runtime.endpointListening(endpoint, 200)); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(await runtime.endpointListening(endpoint, 500), true, '运行进程应已监听');

    const exited = await new Promise(resolve => {
      child.once('exit', () => resolve(true));
      setTimeout(() => resolve(false), 5000);
    });
    assert.equal(exited, true, '空闲超过阈值后运行进程应自行退出');
    assert.equal(await runtime.endpointListening(endpoint, 300), false, '退出后端点不再可连');
    await assert.rejects(() => readFile(join(workspace, '.spec', 'runtime.lock'), 'utf8'), { code: 'ENOENT' });
  } finally {
    child.kill('SIGKILL');
    await rm(workspace, { recursive: true, force: true });
  }
});

test('stopRuntime 停止运行中的进程并释放 lock，无进程时返回 false', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'lm-spec-stop-'));
  try {
    assert.equal(await runtime.stopRuntime(workspace), false, '尚未启动时不应报告已停止');
    const server = await runtime.startRuntime(workspace, { idleTimeoutMs: 0 });
    const endpoint = await runtime.runtimeEndpoint(workspace);
    assert.equal(await runtime.endpointListening(endpoint, 500), true);

    assert.equal(await runtime.stopRuntime(workspace), true);
    // 关闭是异步受理的，等端点真正释放再断言。
    for (let attempt = 0; attempt < 60 && await runtime.endpointListening(endpoint, 200); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal(await runtime.endpointListening(endpoint, 300), false, '停止后端点不再可连');
    // 端点关闭与清理锁是两个异步步骤；等待锁清理完成，仍在超时后断言失败。
    for (let attempt = 0; attempt < 60; attempt++) {
      try { await readFile(join(workspace, '.spec', 'runtime.lock'), 'utf8'); }
      catch (error) { if (error.code === 'ENOENT') break; throw error; }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    await assert.rejects(() => readFile(join(workspace, '.spec', 'runtime.lock'), 'utf8'), { code: 'ENOENT' });
    await server.close();
    assert.equal(await runtime.stopRuntime(workspace), false);
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
