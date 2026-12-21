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

test('change global 更新团队流程资源和推荐 Agent，但保留本机流程与 Agent 覆盖', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-change-global-'));
  const home = path.join(root, 'home');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(root, 'appdata'),
    LM_SPEC_HOME: path.join(root, 'lm-spec-home'),
    LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills'),
    COPILOT_HOME: path.join(root, 'copilot'),
  };
  try {
    const spec = path.join(root, '.spec');
    await mkdir(path.join(spec, 'flows'), { recursive: true });
    await mkdir(path.join(root, '.agents', 'skills', 'alpha'), { recursive: true });
    await mkdir(path.join(root, '.agents', 'skills', 'beta'), { recursive: true });
    await mkdir(path.join(root, '.vscode'), { recursive: true });
    await mkdir(path.join(home, '.codex'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'alpha', 'SKILL.md'), '---\nname: alpha\n---\n');
    await writeFile(path.join(root, '.agents', 'skills', 'beta', 'SKILL.md'), '---\nname: beta\n---\n');
    const mcpConfig = { servers: {
      'alpha-mcp': { type: 'stdio', command: 'alpha-mcp' },
      'beta-mcp': { type: 'stdio', command: 'beta-mcp' },
    } };
    await writeFile(path.join(root, '.vscode', 'mcp.json'), JSON.stringify(mcpConfig, null, 2));
    await writeFile(path.join(home, '.codex', 'config.toml'), '[mcp_servers.alpha-mcp]\ncommand = "alpha-mcp"\n\n[mcp_servers.beta-mcp]\ncommand = "beta-mcp"\n');
    const configBefore = [
      'version: 2',
      'flows: { enabled: [alpha], default: alpha }',
      'features: { mode: module }',
      'agents: { recommended: copilot }',
      'resources: { skills: [alpha], mcps: [alpha-mcp] }',
      'flowResources:',
      '  alpha:',
      '    nodes:',
      '      alpha-node: { skills: [alpha], mcp: [{ server: alpha-mcp, required: true }] }',
      'output: { root: docs, features: { dir: modules }, design: { dir: design } }',
      '',
    ].join('\n');
    const userBefore = [
      'version: 2',
      'agents: { enabled: [copilot], default: copilot }',
      'flows: { enabled: [alpha], default: alpha }',
      'resources:',
      '  skills: [alpha]',
      '  mcps: [alpha-mcp]',
      '  skillInstall: project',
      '  mcpMode: local',
      '  mcpTargets: [{ agent: copilot, scope: project }]',
      '',
    ].join('\n');
    await writeFile(path.join(spec, 'config.yaml'), configBefore);
    await writeFile(path.join(spec, 'user.yaml'), userBefore);
    const alphaFlow = 'version: 2\nname: alpha\ntitle: Alpha\nnodes:\n  - id: alpha-node\n    name: Alpha\n    type: agent\n    resources:\n      mode: all\n      items: [{ type: skill, name: alpha }, { type: mcp, name: alpha-mcp, required: true }]\n';
    const betaFlow = 'version: 2\nname: beta\ntitle: Beta\nnodes:\n  - id: beta-node\n    name: Beta\n    type: agent\n    resources:\n      mode: all\n      items: [{ type: skill, name: beta }, { type: mcp, name: beta-mcp, required: true }]\n';
    await writeFile(path.join(spec, 'flows', 'alpha.yaml'), alphaFlow);
    await writeFile(path.join(spec, 'flows', 'beta.yaml'), betaFlow);

    const preview = spawnSync(process.execPath, [bin, 'change', 'global', '--flows', 'beta', '--default-flow', 'beta', '--agent', 'codex', '--preview', '--cwd', root], {
      encoding: 'utf8', env, timeout: 20000,
    });
    assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
    assert.equal(await readFile(path.join(spec, 'config.yaml'), 'utf8'), configBefore, '预览不得写 config.yaml');
    assert.equal(await readFile(path.join(spec, 'user.yaml'), 'utf8'), userBefore, '预览不得写 user.yaml');

    const applied = spawnSync(process.execPath, [bin, 'change', 'global', '--flows', 'beta', '--default-flow', 'beta', '--agent', 'codex', '--cwd', root], {
      encoding: 'utf8', env, timeout: 20000,
    });
    assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
    const config = parse(await readFile(path.join(spec, 'config.yaml'), 'utf8'));
    assert.deepEqual(config.flows, { enabled: ['beta'], default: 'beta' });
    assert.equal(config.agents.recommended, 'codex');
    assert.deepEqual(config.resources.skills, ['beta']);
    assert.deepEqual(config.resources.mcps, ['beta-mcp']);
    assert.deepEqual(config.flowResources.alpha.nodes['alpha-node'].skills, ['alpha']);
    assert.deepEqual(config.flowResources.beta.nodes['beta-node'].skills, ['beta']);
    assert.equal(await readFile(path.join(spec, 'flows', 'beta.yaml'), 'utf8'), betaFlow, '项目流程内容不得被覆盖');

    const user = parse(await readFile(path.join(spec, 'user.yaml'), 'utf8'));
    assert.deepEqual(user.flows, { enabled: ['alpha'], default: 'alpha' }, '本机流程覆盖应保留');
    assert.deepEqual(user.agents.enabled, ['copilot'], '推荐 Agent 不得覆盖本机 Agent');
    assert.deepEqual([...user.resources.skills].sort(), ['alpha', 'beta']);
    assert.deepEqual([...user.resources.mcps].sort(), ['alpha-mcp', 'beta-mcp']);
    const cacheConfig = parse(await readFile(path.join(spec, '.cache', 'config.yaml'), 'utf8'));
    assert.deepEqual(cacheConfig.flows, { enabled: ['alpha'], default: 'alpha' });
    const cachedFlow = parse(await readFile(path.join(spec, '.cache', 'flow', 'alpha.yaml'), 'utf8'));
    assert.deepEqual(cachedFlow.nodes[0].resources.items.filter(item => item.type === 'skill').map(item => item.name), ['alpha']);
    assert.deepEqual(JSON.parse(await readFile(path.join(root, '.vscode', 'mcp.json'), 'utf8')), mcpConfig);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('change global 首次启用内置流程时复制模板且不覆盖个人 Agent', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-change-global-builtin-'));
  const home = path.join(root, 'home');
  const sharedSkills = path.join(root, 'shared-skills');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(root, 'appdata'),
    LM_SPEC_HOME: path.join(root, 'lm-spec-home'),
    LM_SPEC_SHARED_SKILLS: sharedSkills,
    COPILOT_HOME: path.join(root, 'copilot'),
  };
  try {
    const spec = path.join(root, '.spec');
    await mkdir(path.join(spec, 'flows'), { recursive: true });
    await mkdir(path.join(root, '.vscode'), { recursive: true });
    const bundledFlow = await readFile(new URL('../assets/flows/front-end.yaml', import.meta.url), 'utf8');
    const parsedFlow = parse(bundledFlow);
    const skills = [...new Set(parsedFlow.nodes.flatMap(node => {
      const declared = node.resources?.items.filter(i=>i.type==='skill') ?? [];
      return declared.map(item => typeof item === 'string' ? item : item.name);
    }))];
    const mcps = [...new Set(parsedFlow.nodes.flatMap(node => {
      const declared = node.resources?.items.filter(i=>i.type==='mcp').map(i=>i.name) ?? [];
      return declared.map(item => typeof item === 'string' ? item : item.server);
    }))];
    for (const skill of skills) {
      await mkdir(path.join(sharedSkills, skill), { recursive: true });
      await writeFile(path.join(sharedSkills, skill, 'SKILL.md'), `---\nname: ${skill}\n---\n`);
    }
    const mcpConfig = { servers: Object.fromEntries(mcps.map(name => [name, { type: 'stdio', command: 'test-mcp' }])) };
    await writeFile(path.join(root, '.vscode', 'mcp.json'), JSON.stringify(mcpConfig, null, 2));
    await writeFile(path.join(spec, 'config.yaml'), [
      'version: 2',
      'flows: { enabled: [standard], default: standard }',
      'features: { mode: module }',
      'agents: { recommended: copilot }',
      'resources: { skills: [], mcps: [] }',
      'flowResources: {}',
      'output: { root: docs, features: { dir: modules }, design: { dir: design } }',
      '',
    ].join('\n'));
    await writeFile(path.join(spec, 'user.yaml'), [
      'version: 2',
      'agents: { enabled: [copilot], default: copilot }',
      'resources: { skills: [], mcps: [], skillInstall: shared, mcpMode: local, mcpTargets: [{ agent: copilot, scope: project }] }',
      '',
    ].join('\n'));
    await writeFile(path.join(spec, 'flows', 'standard.yaml'), 'version: 2\nname: standard\ntitle: Custom standard\nnodes: [{ id: work, name: Work, type: agent }]\n');

    const preview = spawnSync(process.execPath, [bin, 'change', 'global', '--flows', 'front-end', '--default-flow', 'front-end', '--agent', 'codex', '--preview', '--cwd', root], {
      encoding: 'utf8', env, timeout: 20000,
    });
    assert.equal(preview.status, 0, `${preview.stdout}\n${preview.stderr}`);
    await assert.rejects(readFile(path.join(spec, 'flows', 'front-end.yaml'), 'utf8'), { code: 'ENOENT' }, '预览不应创建流程副本');
    assert.doesNotMatch(await readFile(path.join(spec, 'config.yaml'), 'utf8'), /recommended: codex/);

    const applied = spawnSync(process.execPath, [bin, 'change', 'global', '--flows', 'front-end', '--default-flow', 'front-end', '--agent', 'codex', '--cwd', root], {
      encoding: 'utf8', env, timeout: 20000,
    });
    assert.equal(applied.status, 0, `${applied.stdout}\n${applied.stderr}`);
    assert.equal(await readFile(path.join(spec, 'flows', 'front-end.yaml'), 'utf8'), bundledFlow);
    assert.match(applied.stdout, /\.spec\/flows\/front-end\.yaml/);
    assert.equal(await readFile(path.join(spec, 'flows', 'standard.yaml'), 'utf8'), 'version: 2\nname: standard\ntitle: Custom standard\nnodes: [{ id: work, name: Work, type: agent }]\n');
    const config = parse(await readFile(path.join(spec, 'config.yaml'), 'utf8'));
    assert.equal(config.agents.recommended, 'codex');
    const user = parse(await readFile(path.join(spec, 'user.yaml'), 'utf8'));
    assert.deepEqual(user.agents.enabled, ['copilot']);
    assert.deepEqual(user.flows, undefined);
  } finally {
    await cleanupWorkspace(root);
  }
});
