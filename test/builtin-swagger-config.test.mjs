import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { previewMcpConfig, applyMcpConfig } from '../dist/resources/mcp-config.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('内置 lm-swagger 生成可直接启动的 MCP 配置且保留已有配置', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-builtin-swagger-'));
  try {
    await mkdir(path.join(root, '.vscode'));
    const preview = await previewMcpConfig(root, 'lm-swagger', 'copilot', 'project');
    assert.equal(preview.entry.command, process.execPath);
    assert.match(preview.entry.args[0], /[\\/]bin[\\/]lm-spec\.js$/);
    assert.deepEqual(preview.entry.args.slice(1), ['mcp', 'serve', 'swagger']);
    await applyMcpConfig(root, preview);
    const before = await readFile(path.join(root, '.vscode', 'mcp.json'), 'utf8');
    const second = await previewMcpConfig(root, 'lm-swagger', 'copilot', 'project');
    assert.equal(second.alreadyConfigured, true);
    assert.equal(second.content, null);
    assert.equal(await readFile(path.join(root, '.vscode', 'mcp.json'), 'utf8'), before);
  } finally { await cleanupWorkspace(root); }
});
