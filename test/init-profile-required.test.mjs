import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('非交互选择含 MCP 的流程且存在多个 VS Code profile 时必须指定目标', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-profile-required-'));
  try {
    const appdata = path.join(root, 'appdata');
    for (const profile of ['first', 'second']) await mkdir(path.join(appdata, 'Code', 'User', 'profiles', profile), { recursive: true });
    const env = { ...process.env, APPDATA: appdata, USERPROFILE: path.join(root, 'home'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills') };
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const run = args => spawnSync(process.execPath, [bin, 'init', '--cwd', root, ...args], { env, encoding: 'utf8', timeout: 15000 });
    const blocked = run(['--flows', 'front-end', '--default-flow', 'front-end']);
    assert.notEqual(blocked.status, 0);
    assert.match(blocked.stderr, /--vscode-profile/);
    assert.equal(run(['--flows', 'front-end', '--default-flow', 'front-end', '--vscode-profile', 'first']).status, 0);
    assert.equal(run(['--flows', 'standard', '--default-flow', 'standard']).status, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('仅默认 VS Code profile 时非交互初始化使用该 profile 检测，不受其他宿主同名服务影响', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-default-profile-'));
  try {
    const other = path.join(root, 'other-mcp.json');
    await writeFile(other, JSON.stringify({ servers: { figma: {} } }));
    const env = { ...process.env, APPDATA: path.join(root, 'appdata'), USERPROFILE: path.join(root, 'home'), LM_SPEC_MCP_CONFIG: other, LM_SPEC_SHARED_SKILLS: path.join(root, 'skills') };
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const result = spawnSync(process.execPath, [bin, 'init', '--cwd', root, '--mcps', 'figma', '--preview'], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    const preview = JSON.parse(result.stdout);
    assert.equal(preview.selection.copilotProfile, 'default');
    assert.equal(preview.resources.mcps.find(item => item.name === 'figma').missing, true);
  } finally { await rm(root, { recursive: true, force: true }); }
});
