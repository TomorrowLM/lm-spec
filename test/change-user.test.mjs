import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));

test('change user 切换本机流程与 Agent，不改 config 并刷新资源和缓存', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-change-user-'));
  const home = path.join(root, 'home');
  const sharedSkills = path.join(root, 'shared-skills');
  const copilotHome = path.join(root, 'copilot');
  const appData = path.join(root, 'appdata');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: appData,
    LM_SPEC_HOME: path.join(root, 'lm-spec-home'),
    LM_SPEC_SHARED_SKILLS: sharedSkills,
    COPILOT_HOME: copilotHome,
  };
  try {
    const spec = path.join(root, '.spec');
    await mkdir(path.join(spec, 'flows'), { recursive: true });
    await mkdir(path.join(root, '.agents', 'skills', 'alpha'), { recursive: true });
    await mkdir(path.join(root, '.agents', 'skills', 'beta'), { recursive: true });
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await mkdir(path.join(spec, '.cache', 'flow'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n');
    await writeFile(path.join(root, '.agents', 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\n');
    await writeFile(path.join(home, '.codex', 'config.toml'), '[mcp_servers.alpha-mcp]\ncommand = "alpha-mcp"\n\n[mcp_servers.beta-mcp]\ncommand = "beta-mcp"\n');
    const configBefore = [
      'version: 2',
      'flows:',
      '  enabled: [alpha]',
      '  default: alpha',
      'features: { mode: module }',
      'resources: { skills: [], mcps: [] }',
      'flowResources: {}',
      'output: { root: docs, features: { dir: modules }, design: { dir: design } }',
      '',
    ].join('\n');
    const userBefore = [
      'version: 2',
      'agents: { enabled: [codex], default: codex }',
      'resources:',
      '  skills: [alpha]',
      '  mcps: [alpha-mcp]',
      '  skillInstall: project',
      '  mcpMode: local',
      '  mcpTargets: [{ agent: codex, scope: shared }]',
      '',
    ].join('\n');
    await writeFile(path.join(spec, 'config.yaml'), configBefore);
    await writeFile(path.join(spec, 'user.yaml'), userBefore);
    await writeFile(path.join(spec, 'flows', 'alpha.yaml'), [
      'version: 2', 'name: alpha', 'title: Alpha', 'nodes:',
      '  - id: alpha-node', '    name: Alpha 节点', '    type: agent',
      '    resources: { mode: all, items: [{ type: skill, name: alpha }, { type: mcp, name: alpha-mcp, required: true }] }', '',
    ].join('\n'));
    await writeFile(path.join(spec, 'flows', 'beta.yaml'), [
      'version: 2', 'name: beta', 'title: Beta', 'nodes:',
      '  - id: beta-node', '    name: Beta 节点', '    type: agent',
      '    resources: { mode: all, items: [{ type: skill, name: beta }, { type: mcp, name: beta-mcp, required: true }] }', '',
    ].join('\n'));
    await writeFile(path.join(spec, '.cache', 'flow', 'alpha.yaml'), 'stale: true\n');

    const result = spawnSync(process.execPath, [bin, 'change', 'user', '--flows', 'beta', '--default-flow', 'beta', '--agents', 'codex', '--cwd', root], {
      encoding: 'utf8', env, timeout: 20000,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);

    const configAfter = await readFile(path.join(spec, 'config.yaml'), 'utf8');
    assert.equal(configAfter, configBefore, '切换个人流程不得改团队 config.yaml');
    const user = parse(await readFile(path.join(spec, 'user.yaml'), 'utf8'));
    assert.deepEqual(user.flows, { enabled: ['beta'], default: 'beta' });
    assert.deepEqual(user.agents.enabled, ['codex']);
    assert.equal(user.agents.default, 'codex');
    assert.deepEqual(user.resources.skills, ['beta']);
    assert.deepEqual(user.resources.mcps, ['beta-mcp']);

    const cacheConfig = parse(await readFile(path.join(spec, '.cache', 'config.yaml'), 'utf8'));
    assert.deepEqual(cacheConfig.flows, { enabled: ['beta'], default: 'beta' });
    assert.deepEqual(cacheConfig.resources.skills, ['beta']);
    assert.deepEqual(cacheConfig.resources.mcps, ['beta-mcp']);
    await assert.rejects(readFile(path.join(spec, '.cache', 'flow', 'alpha.yaml'), 'utf8'), { code: 'ENOENT' });
    const cachedFlow = parse(await readFile(path.join(spec, '.cache', 'flow', 'beta.yaml'), 'utf8'));
    assert.deepEqual(cachedFlow.nodes[0].resources.items.filter(item => item.type === 'skill').map(item => item.name), ['beta']);
    assert.deepEqual(cachedFlow.nodes[0].resources.items.filter(item => item.type === 'mcp').map(item => item.name), ['beta-mcp']);

    const codexConfig = await readFile(path.join(home, '.codex', 'config.toml'), 'utf8');
    assert.match(codexConfig, /mcp_servers\.alpha-mcp/);
    assert.match(codexConfig, /mcp_servers\.beta-mcp/);
  } finally {
    await cleanupWorkspace(root);
  }
});
