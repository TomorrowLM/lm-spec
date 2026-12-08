import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('非交互初始化按所选 VS Code profile 探测 MCP', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-profile-cli-'));
  try {
    const appdata = path.join(root, 'appdata');
    for (const [profile, name] of [['-464ae2bb', 'figma'], ['other', 'lm-swagger']]) {
      const folder = path.join(appdata, 'Code', 'User', 'profiles', profile);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'mcp.json'), JSON.stringify({ servers: { [name]: {} } }));
    }
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: appdata, LM_SPEC_SHARED_SKILLS: path.join(root, 'skills'), LM_SPEC_MCP_CONFIG: path.join(root, 'missing.json') };
    const run = spawnSync(process.execPath, [bin, 'init', '--cwd', root, '--flows', 'front-end', '--default-flow', 'front-end', '--vscode-profile', '-464ae2bb', '--skill-install', 'skip', '--preview'], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(run.status, 0, run.stderr);
    const preview = JSON.parse(run.stdout);
    assert.equal(preview.resources.mcps.find(item => item.name === 'figma').missing, false);
    assert.equal(preview.resources.mcps.find(item => item.name === 'lm-swagger').missing, true);
  } finally { await cleanupWorkspace(root); }
});

test('doctor 使用初始化时选定的 VS Code profile 检查资源', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-profile-doctor-'));
  try {
    const appdata = path.join(root, 'appdata');
    const selected = path.join(appdata, 'Code', 'User', 'profiles', 'selected');
    const other = path.join(appdata, 'Code', 'User', 'profiles', 'other');
    for (const folder of [selected, other]) {
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'mcp.json'), JSON.stringify({ servers: { figma: {} } }));
    }
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: appdata, LM_SPEC_SHARED_SKILLS: path.join(root, 'skills'), LM_SPEC_MCP_CONFIG: path.join(root, 'missing.json') };
    const initialized = spawnSync(process.execPath, [bin, 'init', '--cwd', root, '--flows', 'front-end', '--default-flow', 'front-end', '--vscode-profile', 'selected', '--skill-install', 'skip'], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(path.join(selected, 'mcp.json'), JSON.stringify({ servers: {} }));
    const doctor = spawnSync(process.execPath, [bin, 'doctor', '--cwd', root], { env, encoding: 'utf8', timeout: 15000 });
    const report = JSON.parse(doctor.stdout);
    assert.equal(report.resources.mcps.find(item => item.name === 'figma').missing, true);
  } finally { await cleanupWorkspace(root); }
});
