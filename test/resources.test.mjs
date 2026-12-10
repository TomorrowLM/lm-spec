import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { previewInit, applyInit } from '../dist/project/init/index.js';
import { probeResources } from '../dist/resources/probe.js';
import { previewSkillInstall, applySkillInstall } from '../dist/resources/skills/install.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

/** 用临时公共技能目录与 MCP 配置隔离真实机器状态，保证断言可复现。 */
async function sandbox() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-res-'));
  const shared = path.join(root, 'shared-skills');
  const mcpConfig = path.join(root, 'host-mcp.json');
  await mkdir(shared, { recursive: true });
  process.env.LM_SPEC_SHARED_SKILLS = shared;
  process.env.LM_SPEC_MCP_CONFIG = mcpConfig;
  process.env.APPDATA = path.join(root, 'appdata');
  return { root, shared, mcpConfig };
}

function restore(previous) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

async function writeSkill(base, name, extra = {}) {
  const dir = path.join(base, name);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'SKILL.md'), `# ${name}\n`);
  for (const [relative, content] of Object.entries(extra)) {
    const target = path.join(dir, relative);
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  return dir;
}

test('技能按项目与公共目录判定存在，MCP 按宿主配置的服务名判定', async () => {
  const previous = { APPDATA: process.env.APPDATA, LM_SPEC_SHARED_SKILLS: process.env.LM_SPEC_SHARED_SKILLS, LM_SPEC_MCP_CONFIG: process.env.LM_SPEC_MCP_CONFIG };
  const { root, shared, mcpConfig } = await sandbox();
  try {
    const project = path.join(root, 'project');
    await writeSkill(path.join(project, '.agents', 'skills'), 'local-only');
    await writeSkill(shared, 'shared-only');
    await mkdir(path.join(shared, 'not-a-skill'), { recursive: true });
    await writeFile(mcpConfig, JSON.stringify({ servers: { 'host-only': { command: 'node' } } }));

    const probe = await probeResources(project, ['local-only', 'shared-only', 'not-a-skill', 'absent'], ['host-only', 'absent-mcp']);
    assert.deepEqual(probe.skills.find(item => item.name === 'local-only').found.map(hit => hit.scope), ['project']);
    assert.deepEqual(probe.skills.find(item => item.name === 'shared-only').found.map(hit => hit.scope), ['shared']);
    assert.equal(probe.skills.find(item => item.name === 'not-a-skill').missing, true, '目录存在但没有 SKILL.md 不算可用');
    assert.equal(probe.skills.find(item => item.name === 'absent').missing, true);
    assert.equal(probe.mcps.find(item => item.name === 'host-only').missing, false);
    assert.equal(probe.mcps.find(item => item.name === 'absent-mcp').missing, true);
    assert.ok(probe.searched.some(item => item.kind === 'mcp' && item.exists === false));
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('内置流程中缺失的技能与 MCP 被剔除后写入项目副本，团队资源集登记在 config.yaml', async () => {
  const previous = { APPDATA: process.env.APPDATA, LM_SPEC_SHARED_SKILLS: process.env.LM_SPEC_SHARED_SKILLS, LM_SPEC_MCP_CONFIG: process.env.LM_SPEC_MCP_CONFIG };
  const { root, shared, mcpConfig } = await sandbox();
  try {
    const project = path.join(root, 'project');
    await mkdir(project, { recursive: true });
    // 只提供 brainstorming 与 yunxiao，front-end 声明的其余资源都应判为缺失。
    await writeSkill(shared, 'brainstorming');
    await writeFile(mcpConfig, JSON.stringify({ servers: { yunxiao: {} } }));
    const preview = await previewInit(project, {
      flows: ['front-end'], defaultFlow: 'front-end', featuresMode: 'page', agentsMd: 'skip', templates: 'skip',
    });
    const removedKeys = preview.removed.map(item => `${item.node}:${item.kind}:${item.name}`);
    // local 模式（默认）保持之前口径：宿主没有配置的 MCP 判缺失并剔除。
    assert.ok(removedKeys.includes('p1-discovery:mcp:figma'));
    assert.ok(removedKeys.includes('p2-design:mcp:lm-swagger'));
    assert.ok(removedKeys.includes('p2-design:skill:api-contract'));
    assert.ok(!removedKeys.some(key => key.endsWith(':brainstorming') || key.endsWith(':yunxiao')), '已存在的资源不应被剔除');
    assert.ok(preview.actions.some(text => text.includes('api-contract') && text.includes('skill install')));
    // 缺失技能的动作要指向清单登记的来源与路径，而不只是给一条命令。
    assert.ok(preview.actions.some(text => text.includes('api-contract') && text.includes('TomorrowLM/lm-skill')));
    // figma 需要凭据，local 指引说明不代填并提示可改用网关。
    assert.ok(preview.actions.some(text => text.includes('figma') && text.includes('凭据')));
    assert.deepEqual(preview.flowResources['front-end'].nodes['p1-discovery'].skills, ['brainstorming']);
    assert.deepEqual(preview.flowResources['front-end'].nodes['p1-discovery'].mcp.map(item => item.server), ['yunxiao']);
    assert.deepEqual(preview.flowResources['front-end'].nodes['p2-design'].skills, []);
    assert.deepEqual(preview.flowResources['front-end'].nodes['p2-design'].mcp, []);

    await applyInit(project, preview);
    const written = await readFile(path.join(project, '.spec', 'flows', 'front-end.yaml'), 'utf8');
    const parsed = parse(written);
    // 只核对声明位置：classify 关键词与说明正文里出现的同名词不是资源声明，应原样保留。
    for (const node of parsed.nodes) {
      for (const skill of node.prerequisites?.skills ?? []) assert.ok(!preview.removed.some(item => item.kind === 'skill' && item.name === skill), `技能 ${skill} 应已剔除`);
      for (const mcp of node.prerequisites?.mcp ?? []) {
        const server = typeof mcp === 'string' ? mcp : mcp.server;
        assert.ok(!preview.removed.some(item => item.kind === 'mcp' && item.name === server), `MCP ${server} 应已剔除`);
      }
    }
    assert.deepEqual(parsed.classify.full.find(item => item.name === 'api_contract').keywords, ['接口', 'API', 'api', '契约', 'swagger'], 'classify 关键词不应被剔除波及');
    const discovery = parsed.nodes.find(node => node.id === 'p1-discovery');
    assert.deepEqual(discovery.prerequisites.skills, ['brainstorming']);
    assert.deepEqual(discovery.prerequisites.mcp.map(item => item.server), ['yunxiao']);
    assert.equal(parsed.nodes.find(node => node.id === 'p2-design').prerequisites, undefined, '清空后的 prerequisites 不留空壳');
    assert.ok(written.includes('#'), '剔除应保留原文件注释');
    const teamConfig = parse(await readFile(path.join(project, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(teamConfig.resources.skills, ['brainstorming']);
    assert.deepEqual(teamConfig.resources.mcps, ['yunxiao']);
    assert.equal(teamConfig.resources.mcpMode, 'local', '默认接入模式为 local');
    assert.deepEqual(teamConfig.flowResources['front-end'].nodes['p1-discovery'].mcp.map(item => item.server), ['yunxiao']);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('项目已有流程副本时不覆盖，但缺失资源不登记且提示手工清理', async () => {
  const previous = { APPDATA: process.env.APPDATA, LM_SPEC_SHARED_SKILLS: process.env.LM_SPEC_SHARED_SKILLS, LM_SPEC_MCP_CONFIG: process.env.LM_SPEC_MCP_CONFIG };
  const { root, shared, mcpConfig } = await sandbox();
  try {
    const project = path.join(root, 'project');
    await writeSkill(shared, 'present-skill');
    await writeFile(mcpConfig, JSON.stringify({ servers: { 'present-mcp': {} } }));
    await mkdir(path.join(project, '.spec', 'flows'), { recursive: true });
    const flow = [
      'name: custom',
      'nodes:',
      '  - id: design',
      '    type: agent',
      '    prerequisites:',
      '      # 保留注释，验证剔除不破坏文件其余内容',
      '      skills: [present-skill, absent-skill]',
      '      mcp:',
      '        - { server: present-mcp, tools: [a], required: true }',
      '        - { server: absent-mcp, tools: [b], required: false }',
      '  - id: only-missing',
      '    type: agent',
      '    prerequisites:',
      '      skills: [absent-skill]',
      '',
    ].join('\n');
    await writeFile(path.join(project, '.spec', 'flows', 'custom.yaml'), flow);

    const preview = await previewInit(project, {
      flows: ['custom'], defaultFlow: 'custom', featuresMode: 'module', agentsMd: 'skip', templates: 'skip',
    });
    assert.deepEqual(preview.removed.map(item => `${item.node}:${item.kind}:${item.name}`).sort(), [
      'design:mcp:absent-mcp', 'design:skill:absent-skill', 'only-missing:skill:absent-skill',
    ].sort());
    assert.ok(preview.skipped.includes('.spec/flows/custom.yaml'));
    assert.ok(preview.warnings.some(text => text.includes('未改写') && text.includes('lm-spec update template')));
    assert.deepEqual(preview.flowResources.custom.nodes.design, { skills: ['present-skill'], mcp: [{ server: 'present-mcp', tools: ['a'], required: true }] });
    assert.deepEqual(preview.flowResources.custom.nodes['only-missing'], { skills: [], mcp: [] });

    await applyInit(project, preview);
    assert.equal(await readFile(path.join(project, '.spec', 'flows', 'custom.yaml'), 'utf8'), flow, '已有副本必须原样保留');
    const teamConfig = parse(await readFile(path.join(project, '.spec', 'config.yaml'), 'utf8'));
    assert.ok(!teamConfig.resources.skills.includes('absent-skill'));
    assert.ok(!teamConfig.resources.mcps.includes('absent-mcp'));
    assert.deepEqual(teamConfig.flowResources.custom.nodes.design, { skills: ['present-skill'], mcp: [{ server: 'present-mcp', tools: ['a'], required: true }] });
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('全部资源可用时不生成流程副本，内置模板保持原样', async () => {
  const previous = { APPDATA: process.env.APPDATA, LM_SPEC_SHARED_SKILLS: process.env.LM_SPEC_SHARED_SKILLS, LM_SPEC_MCP_CONFIG: process.env.LM_SPEC_MCP_CONFIG };
  const { root, shared, mcpConfig } = await sandbox();
  try {
    const project = path.join(root, 'project');
    await mkdir(project, { recursive: true });
    await writeSkill(shared, 'present-skill');
    await writeFile(mcpConfig, JSON.stringify({ mcpServers: { 'present-mcp': {} } }));
    await mkdir(path.join(project, '.spec', 'flows'), { recursive: true });
    const flow = 'name: custom\nnodes:\n  - id: design\n    type: agent\n    prerequisites:\n      skills: [present-skill]\n      mcp: [present-mcp]\n';
    await writeFile(path.join(project, '.spec', 'flows', 'custom.yaml'), flow);
    const preview = await previewInit(project, { flows: ['custom'], defaultFlow: 'custom', featuresMode: 'module', agentsMd: 'skip', templates: 'skip' });
    assert.deepEqual(preview.removed, []);
    assert.ok(!preview.files.some(file => file.path === '.spec/flows/custom.yaml'));
    await applyInit(project, preview);
    assert.equal(await readFile(path.join(project, '.spec', 'flows', 'custom.yaml'), 'utf8'), flow);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('缺失技能可从本地来源安装到项目或公共目录，已存在文件不覆盖', async () => {
  const previous = { APPDATA: process.env.APPDATA, LM_SPEC_SHARED_SKILLS: process.env.LM_SPEC_SHARED_SKILLS, LM_SPEC_MCP_CONFIG: process.env.LM_SPEC_MCP_CONFIG };
  const { root, shared, mcpConfig } = await sandbox();
  try {
    const project = path.join(root, 'project');
    await mkdir(project, { recursive: true });
    await writeFile(mcpConfig, JSON.stringify({ servers: {} }));
    const library = path.join(root, 'library');
    await writeSkill(library, 'fetch-me', { 'scripts/run.mjs': 'console.log(1);\n' });

    const toProject = await previewSkillInstall(project, 'fetch-me', 'project', library);
    assert.deepEqual(toProject.files.map(file => file.path).sort(), ['SKILL.md', 'scripts/run.mjs']);
    assert.equal(toProject.source.kind, 'local');
    const applied = await applySkillInstall(project, toProject);
    assert.equal(applied.created.length, 2);
    assert.equal(await readFile(path.join(project, '.agents', 'skills', 'fetch-me', 'scripts', 'run.mjs'), 'utf8'), 'console.log(1);\n');
    const probe = await probeResources(project, ['fetch-me'], []);
    assert.equal(probe.skills[0].missing, false);

    // 目标已存在时跳过，不覆盖用户改动。
    await writeFile(path.join(project, '.agents', 'skills', 'fetch-me', 'SKILL.md'), '本地改动\n');
    const again = await previewSkillInstall(project, 'fetch-me', 'project', library);
    assert.ok(again.skipped.includes('SKILL.md'));
    await applySkillInstall(project, again);
    assert.equal(await readFile(path.join(project, '.agents', 'skills', 'fetch-me', 'SKILL.md'), 'utf8'), '本地改动\n');

    const toShared = await previewSkillInstall(project, 'fetch-me', 'shared', library);
    assert.equal(toShared.targetDir, path.join(shared, 'fetch-me'));
    assert.ok(toShared.warnings.some(text => text.includes('工作区之外')));
    await applySkillInstall(project, toShared);
    assert.equal(await readFile(path.join(shared, 'fetch-me', 'SKILL.md'), 'utf8'), '# fetch-me\n');

    await assert.rejects(() => previewSkillInstall(project, 'no-such-skill', 'project', library), /没有技能 no-such-skill/);
    await assert.rejects(() => previewSkillInstall(project, '../escape', 'project', library), /无效/);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});
