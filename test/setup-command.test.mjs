import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('setup 同步配置技能与 local MCP、注入 lm-spec 技能并保留已有 MCP 配置', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-setup-command-'));
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LM_SPEC_SHARED_SKILLS: process.env.LM_SPEC_SHARED_SKILLS,
    LM_SPEC_SKILL_SOURCE_DIR: process.env.LM_SPEC_SKILL_SOURCE_DIR,
    LM_SPEC_MCP_CONFIG: process.env.LM_SPEC_MCP_CONFIG,
  };
  try {
    const sharedSkills = path.join(root, 'shared-skills');
    const skillSource = path.join(root, 'skill-source');
    await mkdir(path.join(root, '.spec'), { recursive: true });
    await mkdir(path.join(skillSource, 'brainstorming'), { recursive: true });
    await writeFile(path.join(skillSource, 'brainstorming', 'SKILL.md'), '---\nname: brainstorming\n---\n');
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 2',
      'flows:',
      '  enabled: [standard]',
      '  default: standard',
      'features:',
      '  mode: page',
      'resources:',
      '  skills: [brainstorming]',
      '  mcps: [gitnexus]',
      '  mcpMode: local',
      '  skillInstall: project',
      '  mcpTargets:',
      '    - agent: copilot',
      '      scope: project',
      'flowResources: {}',
      'output:',
      '  root: docs',
      '  features:',
      '    dir: pages',
      '  design:',
      '    dir: design',
      '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\n');

    process.env.HOME = path.join(root, 'home');
    process.env.USERPROFILE = path.join(root, 'home');
    process.env.APPDATA = path.join(root, 'appdata');
    process.env.LM_SPEC_SHARED_SKILLS = sharedSkills;
    process.env.LM_SPEC_SKILL_SOURCE_DIR = skillSource;
    process.env.LM_SPEC_MCP_CONFIG = path.join(root, 'missing-codex-mcp.json');

    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const run = spawnSync(process.execPath, [bin, 'setup', '--cwd', root], { env: process.env, encoding: 'utf8', timeout: 15000 });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.match(result.actions.join('\n'), /brainstorming/);
    assert.match(result.actions.join('\n'), /gitnexus/);
    assert.match(result.actions.join('\n'), /lm-spec/);

    const installedSkill = await readFile(path.join(root, '.agents', 'skills', 'brainstorming', 'SKILL.md'), 'utf8');
    assert.match(installedSkill, /name: brainstorming/);
    const lmSpecSkill = await readFile(path.join(sharedSkills, 'lm-spec', 'SKILL.md'), 'utf8');
    assert.match(lmSpecSkill, /\.spec\/\.cache\/config\.yaml/);
    assert.match(lmSpecSkill, /\.spec\/\.cache\/flow/);
    assert.doesNotMatch(lmSpecSkill, /启用流程 standard/);
    assert.doesNotMatch(lmSpecSkill, /MCP gitnexus/);
    assert.equal(result.resources.skills.find(item => item.name === 'brainstorming')?.missing, false);
    assert.equal(result.resources.skills.find(item => item.name === 'lm-spec')?.missing, false);
    assert.equal(result.resources.mcps.find(item => item.name === 'gitnexus')?.missing, false);

    const mcpFile = path.join(root, '.vscode', 'mcp.json');
    const writtenConfig = JSON.parse(await readFile(mcpFile, 'utf8'));
    assert.equal(writtenConfig.servers.gitnexus.command, 'npx');
    const customConfig = { servers: { gitnexus: { type: 'stdio', command: 'custom-command', args: ['keep-me'] } } };
    await writeFile(mcpFile, JSON.stringify(customConfig, null, 2));
    const second = spawnSync(process.execPath, [bin, 'setup', '--cwd', root], { env: process.env, encoding: 'utf8', timeout: 15000 });
    assert.equal(second.status, 0, second.stderr);
    assert.deepEqual(JSON.parse(await readFile(mcpFile, 'utf8')), customConfig);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await cleanupWorkspace(root);
  }
});

test('setup 的 gateway 模式按 mcpTargets 写入单条 lm-spec 网关', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-setup-gateway-command-'));
  const previous = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    APPDATA: process.env.APPDATA,
    LM_SPEC_SHARED_SKILLS: process.env.LM_SPEC_SHARED_SKILLS,
    LM_SPEC_MCP_CONFIG: process.env.LM_SPEC_MCP_CONFIG,
  };
  try {
    await mkdir(path.join(root, '.spec'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 2',
      'flows:',
      '  enabled: [standard]',
      '  default: standard',
      'features:',
      '  mode: module',
      'resources:',
      '  skills: []',
      '  mcps: [gitnexus]',
      '  mcpMode: gateway',
      '  mcpTargets:',
      '    - agent: copilot',
      '      scope: project',
      'flowResources: {}',
      'output:',
      '  root: docs',
      '  features:',
      '    dir: modules',
      '  design:',
      '    dir: design',
      '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\n');
    process.env.HOME = path.join(root, 'home');
    process.env.USERPROFILE = path.join(root, 'home');
    process.env.APPDATA = path.join(root, 'appdata');
    process.env.LM_SPEC_SHARED_SKILLS = path.join(root, 'shared-skills');
    process.env.LM_SPEC_MCP_CONFIG = path.join(root, 'missing-codex-mcp.json');

    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const run = spawnSync(process.execPath, [bin, 'setup', '--cwd', root], { env: process.env, encoding: 'utf8', timeout: 15000 });
    assert.equal(run.status, 0, run.stderr);
    const result = JSON.parse(run.stdout);
    assert.match(result.actions.join('\n'), /lm-spec 网关服务已写入/);
    assert.equal(result.resources.skills.find(item => item.name === 'lm-spec')?.missing, false);
    assert.equal(result.resources.mcps.find(item => item.name === 'gitnexus')?.missing, false);
    const config = JSON.parse(await readFile(path.join(root, '.vscode', 'mcp.json'), 'utf8'));
    assert.equal(config.servers['lm-spec'].args.at(-1), 'serve');
    assert.equal(Object.hasOwn(config.servers, 'gitnexus'), false);
    const skill = await readFile(path.join(root, 'shared-skills', 'lm-spec', 'SKILL.md'), 'utf8');
    assert.match(skill, /\.spec\/\.cache\/config\.yaml/);
    assert.match(skill, /当前项目的这两个缓存文件/);
    assert.doesNotMatch(skill, /功能说明按模块或能力组织/);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await cleanupWorkspace(root);
  }
});
