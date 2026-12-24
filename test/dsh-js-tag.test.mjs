import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';

test('DSH !!js 标签不会执行或输出警告，setup 检测和 MCP 配置仍可用', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-dsh-js-tag-'));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const patchFile = path.join(home, '.dsh', 'profiles', 'headless', 'cordis.patch.yml');
  const marker = path.join(root, 'must-not-exist');
  try {
    await mkdir(path.dirname(patchFile), { recursive: true });
    await mkdir(path.join(project, '.spec'), { recursive: true });
    const original = `- insert:\n    - name: '@deepseek-ai/dsh-mcp-client'\n      config:\n        serverName: gitnexus\n        token: !!js require('node:fs').writeFileSync('${marker.replaceAll('\\', '/')}','bad')\n`;
    await writeFile(patchFile, original);
    await writeFile(path.join(project, '.spec', 'config.yaml'), 'version: 2\nflows: {enabled: [standard], default: standard}\nfeatures: {mode: module}\noutput: {root: docs, features: {dir: features}, design: {dir: design}}\nresources: {skills: [], mcps: [gitnexus], mcpMode: local}\nflowResources: {}\n');
    const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills'), LM_SPEC_MCP_CONFIG: path.join(root, 'missing.json') };
    const bin = path.resolve('bin/lm-spec.js');
    const setup = spawnSync(process.execPath, [bin, 'setup', '--agents', 'dsh', '--preview', '--cwd', project], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(setup.status, 0, setup.stderr);
    assert.doesNotMatch(setup.stderr, /TAG_RESOLVE_FAILED|YAMLWarning/);
    const setupResult = JSON.parse(setup.stdout);
    assert.equal(setupResult.resources.mcps.find(item => item.name === 'gitnexus')?.missing, false);
    const config = spawnSync(process.execPath, [bin, 'mcp', 'config', 'lm-swagger', '--agent', 'dsh', '--scope', 'shared', '--profile', 'headless', '--cwd', project], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(config.status, 0, config.stderr);
    assert.doesNotMatch(config.stderr, /TAG_RESOLVE_FAILED|YAMLWarning/);
    assert.ok((await readFile(patchFile, 'utf8')).startsWith(original));
    await assert.rejects(readFile(marker), { code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
