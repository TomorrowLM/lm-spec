import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEnabledServers, routeToolName } from '../dist/mcp/gateway/index.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));

/** 与宿主对话的最小 stdio 客户端：行分隔 JSON-RPC。 */
function gatewayClient(args, env) {
  const child = spawn(process.execPath, [bin, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let buffer = '';
  const pending = new Map();
  let id = 0;
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let index;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line);
        if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
      } catch { /* 非协议行忽略 */ }
    }
  });
  return {
    request(method, params) {
      return new Promise((resolve, reject) => {
        const mid = ++id;
        pending.set(mid, resolve);
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: mid, method, params }) + '\n');
        setTimeout(() => { if (pending.has(mid)) { pending.delete(mid); reject(new Error(`timeout ${method}`)); } }, 20000);
      });
    },
    notify(method) { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n'); },
    close() { child.kill(); },
  };
}

test('服务集合：--servers 显式 > 项目 config > 默认；内置服务始终并入项目集合', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-gw-resolve-'));
  try {
    // 项目外：默认集合含全部可代理服务。
    const outside = await resolveEnabledServers({ root });
    assert.equal(outside.source, 'default');
    for (const name of ['gitnexus', 'lm-swagger', 'figma', 'yunxiao']) assert.ok(outside.names.includes(name));
    // 显式集合优先，未收录或不支持代理的服务报错。
    const flagged = await resolveEnabledServers({ root, servers: ['figma', 'lm-swagger'] });
    assert.equal(flagged.source, 'flag');
    assert.deepEqual(flagged.names, ['figma', 'lm-swagger']);
    await assert.rejects(() => resolveEnabledServers({ root, servers: ['no-such'] }), /未收录/);
    // 项目内：按合并 config 的 resources.mcps，内置 lm-swagger 零前置条件始终并入。
    await mkdir(path.join(root, '.spec'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'version: 2\nflows:\n  enabled: [standard]\n  default: standard\nfeatures:\n  mode: module\nresources:\n  skills: []\n  mcps: [yunxiao]\n  mcpMode: gateway\n');
    const project = await resolveEnabledServers({ root });
    assert.equal(project.source, 'project');
    assert.deepEqual(project.names.sort(), ['lm-swagger', 'yunxiao']);
  } finally { await cleanupWorkspace(root); }
});

test('裸工具名唯一命中时容错路由，重名与未知服务给出明确错误', () => {
  const upstreams = new Map([
    ['lm-swagger', { entry: {}, tools: [{ name: 'get_swagger_mcp' }], error: null }],
    ['figma', { entry: {}, tools: [{ name: 'get_figma_data' }], error: null }],
    ['other', { entry: {}, tools: [{ name: 'get_figma_data' }], error: null }],
  ]);
  assert.deepEqual(routeToolName('lm-swagger__get_swagger_mcp', upstreams), { server: 'lm-swagger', tool: 'get_swagger_mcp' });
  assert.deepEqual(routeToolName('get_swagger_mcp', upstreams), { server: 'lm-swagger', tool: 'get_swagger_mcp' });
  assert.match(routeToolName('get_figma_data', upstreams).error, /多个服务/);
  assert.match(routeToolName('absent__tool', upstreams).error, /未在当前网关启用/);
  assert.match(routeToolName('no_such_tool', upstreams).error, /找不到工具/);
});

test('网关 stdio 端到端：前缀工具可见，内置调用成功，缺凭据服务保留 status 与修复指引', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-gw-e2e-'));
  const env = {
    ...process.env,
    HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'),
    LM_SPEC_HOME: path.join(root, 'lm-home'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills'),
  };
  delete env.YUNXIAO_TOKEN;
  delete env.YUNXIAO_ACCESS_TOKEN;
  delete env.FIGMA_API_KEY;
  const client = gatewayClient(['mcp', 'serve', '--servers', 'lm-swagger,yunxiao', '--cwd', root], env);
  try {
    const init = await client.request('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'gw-test', version: '0.1.0' } });
    assert.equal(init.result.serverInfo.name, 'lm-spec');
    assert.match(init.result.instructions, /服务名__工具名/);
    client.notify('notifications/initialized');
    const list = await client.request('tools/list', {});
    const names = list.result.tools.map(tool => tool.name);
    assert.ok(names.includes('lm-swagger__get_swagger_mcp'), `实际工具：${names.join(', ')}`);
    // 云效缺凭据：不联网也应保留 status 占位并说明 login 命令。
    assert.ok(names.includes('yunxiao__status'));
    const status = list.result.tools.find(tool => tool.name === 'yunxiao__status');
    assert.match(status.description, /credentials login yunxiao/);
    // 内置工具带前缀调用：传 document 避免联网。
    const document = { swagger: '2.0', info: { title: 'fixture', version: '1' }, paths: { '/example': { get: { operationId: 'exampleGet', responses: { 200: { description: 'ok' } } } } } };
    const call = await client.request('tools/call', { name: 'lm-swagger__get_swagger_mcp', arguments: { document, operationId: 'exampleGet' } });
    assert.ok(call.result?.content?.length, JSON.stringify(call).slice(0, 400));
    // 裸名容错：唯一命中同样成功。
    const bare = await client.request('tools/call', { name: 'get_swagger_mcp', arguments: { document, operationId: 'exampleGet' } });
    assert.ok(bare.result?.content?.length);
    // 未启用服务的明确错误。
    const absent = await client.request('tools/call', { name: 'figma__get_figma_data', arguments: {} });
    assert.equal(absent.result.isError, true);
    assert.match(absent.result.content[0].text, /未在当前网关启用/);
  } finally {
    client.close();
    await cleanupWorkspace(root);
  }
});
