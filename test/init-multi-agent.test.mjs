import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import * as setup from '../dist/cli/wizard/resource-setup.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('多 Agent 独立预览并注入缺失 MCP，已存在服务保留，预览不会写文件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-multi-agent-'));
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, APPDATA: process.env.APPDATA };
  try {
    const home = path.join(root, 'home');
    Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(root, 'appdata') });
    const project = path.join(root, 'project');
    const vscode = path.join(project, '.vscode', 'mcp.json');
    await mkdir(path.dirname(vscode), { recursive: true });
    await writeFile(vscode, '{"servers":{"gitnexus":{"command":"existing"}}}');
    const targets = [{ agent: 'copilot', scope: 'project' }, { agent: 'cursor', scope: 'project' }];
    assert.equal(typeof setup.previewAgentResources, 'function');
    const plan = await setup.previewAgentResources(project, ['gitnexus'], targets);
    assert.equal(plan.entries.length, 2);
    assert.equal(plan.entries.find(item => item.target.agent === 'copilot').preview.alreadyConfigured, true);
    assert.equal(plan.entries.find(item => item.target.agent === 'cursor').preview.alreadyConfigured, false);
    await assert.rejects(readFile(path.join(project, '.cursor', 'mcp.json')), { code: 'ENOENT' });
    await setup.applyAgentResources(project, plan);
    assert.equal(JSON.parse(await readFile(vscode, 'utf8')).servers.gitnexus.command, 'existing');
    assert.deepEqual(JSON.parse(await readFile(path.join(project, '.cursor', 'mcp.json'), 'utf8')).mcpServers.gitnexus.args, ['gitnexus@1.6.12', 'mcp']);
  } finally {
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await cleanupWorkspace(root);
  }
});
