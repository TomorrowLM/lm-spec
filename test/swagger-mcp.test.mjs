import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

test('内置 Swagger MCP 通过 stdio 列出并调用工具', async () => {
  const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
  const child = spawn(process.execPath, [bin, 'mcp', 'serve', 'swagger'], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const request = async (id, method, params = {}) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    for (;;) {
      const result = await Promise.race([lines.next(), new Promise((_, reject) => setTimeout(() => reject(new Error(`服务未响应 ${method}: ${stderr}`)), 5000))]);
      assert.equal(result.done, false, `服务提前退出: ${stderr}`);
      const message = JSON.parse(result.value);
      if (message.id === id) return message;
    }
  };
  try {
    const init = await request(1, 'initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.ok(init.result, JSON.stringify(init));
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    const list = await request(2, 'tools/list');
    assert.ok(list.result.tools.some(tool => tool.name === 'get_swagger_mcp'));
    const document = { swagger: '2.0', info: { title: 'fixture', version: '1' }, paths: { '/example': { get: { operationId: 'exampleGet', responses: { 200: { description: 'ok' } } } } } };
    const call = await request(3, 'tools/call', { name: 'get_swagger_mcp', arguments: { document, operationId: 'exampleGet' } });
    assert.equal(call.result?.isError, undefined, JSON.stringify(call));
    assert.match(call.result.content.map(item => item.text).join(''), /exampleGet/);
    const missing = await request(4, 'tools/call', { name: 'get_swagger_mcp', arguments: {} });
    assert.ok(missing.error || missing.result?.isError, JSON.stringify(missing));
  } finally { child.kill(); }
});
