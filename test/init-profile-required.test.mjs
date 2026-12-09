import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

test('非交互初始化遇到多个 VS Code profile 时无需指定 profile', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-profile-required-'));
  try {
    const appdata = path.join(root, 'appdata');
    for (const profile of ['first', 'second']) await mkdir(path.join(appdata, 'Code', 'User', 'profiles', profile), { recursive: true });
    const env = { ...process.env, APPDATA: appdata, USERPROFILE: path.join(root, 'home'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills') };
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const run = args => spawnSync(process.execPath, [bin, 'init', '--cwd', root, ...args], { env, encoding: 'utf8', timeout: 15000 });
    const initialized = run(['--flows', 'front-end', '--default-flow', 'front-end', '--preview']);
    assert.equal(initialized.status, 0, initialized.stderr);
    assert.equal(run(['--flows', 'front-end', '--default-flow', 'front-end']).status, 0);
    assert.equal(run(['--flows', 'standard', '--default-flow', 'standard']).status, 0);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('初始化自动检测默认 profile、具名 profiles 与通用自定义位置', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-default-profile-'));
  try {
    const other = path.join(root, 'other-mcp.json');
    await writeFile(other, JSON.stringify({ servers: { figma: {} } }));
    const env = { ...process.env, APPDATA: path.join(root, 'appdata'), USERPROFILE: path.join(root, 'home'), LM_SPEC_MCP_CONFIG: other, LM_SPEC_SHARED_SKILLS: path.join(root, 'skills') };
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const result = spawnSync(process.execPath, [bin, 'init', '--cwd', root, '--mcps', 'figma', '--preview'], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    const preview = JSON.parse(result.stdout);
    assert.equal(Object.hasOwn(preview.selection, 'copilotProfile'), false);
    assert.equal(preview.resources.mcps.find(item => item.name === 'figma').missing, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
