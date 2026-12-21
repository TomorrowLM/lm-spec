import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const bin = path.resolve('bin/lm-spec.js');
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-resource-config-'));
  const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'),
    APPDATA: path.join(root, 'appdata'), LM_SPEC_HOME: path.join(root, 'registry'),
    LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills') };
  const run = (...args) => {
    const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { env, encoding: 'utf8', timeout: 20000 });
    return { ...result, text: (result.stdout ?? '') + (result.stderr ?? '') };
  };
  await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
  await writeFile(path.join(root, '.spec', 'config.yaml'), 'version: 2\nflows: {enabled: [custom], default: custom}\nfeatures: {mode: module}\nresources: {skills: [], mcps: []}\nflowResources: {}\n');
  await writeFile(path.join(root, '.spec', 'flows', 'custom.yaml'), 'version: 2\nname: custom\nnodes: [{id: work, type: agent}]\n');
  return { root, run };
}

test('setup 保存本机选择并保持团队配置不变，重复执行不重复写 MCP', async () => {
  const { root, run } = await fixture();
  try {
    const teamFile = path.join(root, '.spec', 'config.yaml');
    const teamBefore = await readFile(teamFile, 'utf8');
    const first = run('setup', '--agents', 'codex', '--no-prompt');
    assert.equal(first.status, 0, first.text);
    const user = parse(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'));
    assert.deepEqual(user.agents.enabled, ['codex']);
    assert.equal(user.resources.skillInstall, 'shared');
    assert.equal(user.resources.mcpMode, 'local');
    assert.equal(user.resources.mcpTargets[0].agent, 'codex');
    assert.equal(await readFile(teamFile, 'utf8'), teamBefore);
    const target = run('mcp', 'config', 'lm-swagger');
    assert.equal(target.status, 0, target.text);
    const config = path.join(root, 'home', '.codex', 'config.toml');
    const original = await readFile(config, 'utf8');
    const again = run('mcp', 'config', 'lm-swagger');
    assert.equal(again.status, 0, again.text);
    assert.equal(await readFile(config, 'utf8'), original);
  } finally { await cleanupWorkspace(root); }
});

test('没有保存 MCP 目标时提示 setup，显式目标仍可写入', async () => {
  const { root, run } = await fixture();
  try {
    const missing = run('mcp', 'config', 'lm-swagger');
    assert.equal(missing.status, 1, missing.text);
    assert.match(missing.text, /lm-spec setup/);
    const explicit = run('mcp', 'config', 'lm-swagger', '--agent', 'copilot', '--scope', 'project');
    assert.equal(explicit.status, 0, explicit.text);
    assert.match(await readFile(path.join(root, '.vscode', 'mcp.json'), 'utf8'), /lm-swagger/);
  } finally { await cleanupWorkspace(root); }
});
