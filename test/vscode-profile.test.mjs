import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { probeResources } from '../dist/resources/probe.js';
import { mcpConfigTarget, previewMcpConfig, applyMcpConfig, expandMcpConfigTargets } from '../dist/mcp/config/index.js';
import { previewInit } from '../dist/project/init/index.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';

test('选定 VS Code profile 后仅在该 profile 与项目中检测和写入 MCP', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-vscode-profile-'));
  const old = process.env.APPDATA;
  try {
    process.env.APPDATA = path.join(temp, 'appdata');
    const project = path.join(temp, 'project');
    const profile = path.join(process.env.APPDATA, 'Code', 'User', 'profiles', '-464ae2bb');
    const other = path.join(process.env.APPDATA, 'Code', 'User', 'profiles', 'other');
    await mkdir(project, { recursive: true });
    await mkdir(profile, { recursive: true });
    await mkdir(other, { recursive: true });
    await writeFile(path.join(profile, 'mcp.json'), JSON.stringify({ servers: { figma: {}, 'lm-swagger': {} } }));
    await writeFile(path.join(other, 'mcp.json'), JSON.stringify({ servers: { 'other-only': {} } }));
    const result = await probeResources(project, [], ['figma', 'lm-swagger', 'other-only'], { copilotProfile: '-464ae2bb' });
    assert.deepEqual(result.mcps.map(item => item.missing), [false, false, true]);
    const target = await mcpConfigTarget(project, 'copilot', 'shared', process.env, '-464ae2bb');
    assert.equal(target.file, path.join(profile, 'mcp.json'));
    const allTargets = await expandMcpConfigTargets(project, { agent: 'copilot', scope: 'shared' });
    assert.deepEqual(allTargets.map(item => item.profile), ['default', '-464ae2bb', 'other']);
    await assert.rejects(() => mcpConfigTarget(project, 'copilot', 'shared', process.env, '../other'), /profile 标识无效/);
    await assert.rejects(() => probeResources(project, [], ['figma'], { copilotProfile: 'nonexistent' }), /profile.*不存在/);
    await assert.rejects(() => previewMcpConfig(project, 'gitnexus', 'copilot', 'shared', 'nonexistent'), /profile.*不存在/);
    const preview = await previewMcpConfig(project, 'gitnexus', 'copilot', 'shared', '-464ae2bb');
    await applyMcpConfig(project, preview);
    assert.ok(JSON.parse(await readFile(path.join(profile, 'mcp.json'), 'utf8')).servers.gitnexus);
    const init = await previewInit(project, { flows: ['front-end'], defaultFlow: 'front-end', agentsMd: 'skip', templates: 'skip' });
    assert.ok(!init.removed.some(item => item.kind === 'mcp' && ['figma', 'lm-swagger'].includes(item.name)));
  } finally {
    if (old === undefined) delete process.env.APPDATA; else process.env.APPDATA = old;
    await rm(temp, { recursive: true, force: true });
  }
});

test('初始化向导不选择 profile，并将用户级 MCP 补齐到所有 VS Code profiles', async () => {
  const temp = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-vscode-wizard-'));
  try {
    const project = path.join(temp, 'project');
    const appdata = path.join(temp, 'appdata');
    const profile = path.join(appdata, 'Code', 'User', 'profiles', '-464ae2bb');
    const otherProfile = path.join(appdata, 'Code', 'User', 'profiles', 'other');
    await mkdir(project, { recursive: true });
    await mkdir(profile, { recursive: true });
    await mkdir(otherProfile, { recursive: true });
    await writeFile(path.join(profile, 'mcp.json'), JSON.stringify({ servers: { 'lm-swagger': {} } }));
    const env = { ...process.env, APPDATA: appdata, USERPROFILE: path.join(temp, 'home'), LM_SPEC_SHARED_SKILLS: path.join(temp, 'skills') };
    const input = ['copilot', 'front-end', 'docs', 'inject', 'project', 'none', 'shared', 'lm-swagger', 'local', 'yes', 'yes', 'yes'].join('\n');
    const result = spawnSync(process.execPath, [fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url)), 'init', '--cwd', project, '--interactive'], { env, input, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /选择 Copilot 的 VS Code profile/);
    const config = parse(await readFile(path.join(project, '.spec', 'config.yaml'), 'utf8'));
    assert.equal(Object.hasOwn(config.resources, 'copilotProfile'), false);
    assert.deepEqual(config.resources.mcps, ['lm-swagger']);
    assert.ok(JSON.parse(await readFile(path.join(appdata, 'Code', 'User', 'mcp.json'), 'utf8')).servers['lm-swagger']);
    assert.ok(JSON.parse(await readFile(path.join(otherProfile, 'mcp.json'), 'utf8')).servers['lm-swagger']);
    assert.equal(
      await readFile(path.join(project, '.spec', 'flows', 'front-end.yaml'), 'utf8'),
      await readFile(new URL('../assets/flows/front-end.yaml', import.meta.url), 'utf8'),
      '初始化只复制团队流程模板，不把本机 MCP 选择写进流程文件',
    );
  } finally { await rm(temp, { recursive: true, force: true }); }
});
