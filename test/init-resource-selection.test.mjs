import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { previewInit, applyInit } from '../dist/project/init/index.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('明确选择的资源写入团队默认；流程源声明保持解耦', async () => {
  const previous = { LM_SPEC_SHARED_SKILLS: process.env.LM_SPEC_SHARED_SKILLS, LM_SPEC_MCP_CONFIG: process.env.LM_SPEC_MCP_CONFIG, LM_SPEC_AGENTS: process.env.LM_SPEC_AGENTS };
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-selected-'));
  try {
    const shared = path.join(root, 'skills');
    const project = path.join(root, 'new');
    const existing = path.join(root, 'existing');
    await mkdir(path.join(shared, 'brainstorming'), { recursive: true });
    await writeFile(path.join(shared, 'brainstorming', 'SKILL.md'), '# brainstorming\n');
    await mkdir(path.join(shared, 'api-contract'), { recursive: true });
    await writeFile(path.join(shared, 'api-contract', 'SKILL.md'), '# api-contract\n');
    await mkdir(project, { recursive: true });
    await mkdir(path.join(existing, '.spec', 'flows'), { recursive: true });
    const registry = path.join(root, 'agents.yaml');
    await writeFile(registry, 'version: 1\nagents: {}\n');
    const mcps = path.join(root, 'mcps.json');
    await writeFile(mcps, JSON.stringify({ servers: { yunxiao: {}, 'lm-swagger': {}, swagger: {} } }));
    process.env.LM_SPEC_SHARED_SKILLS = shared;
    process.env.LM_SPEC_MCP_CONFIG = mcps;
    process.env.LM_SPEC_AGENTS = registry;

    const selection = {
      flows: ['front-end'], defaultFlow: 'front-end', agentsMd: 'skip', templates: 'skip',
      selectedResources: { skills: ['brainstorming'], mcps: ['yunxiao'] },
    };
    const preview = await previewInit(project, selection);
    assert.deepEqual(preview.flowResources['front-end'].nodes['p1-discovery'].skills, ['brainstorming']);
    assert.deepEqual(preview.flowResources['front-end'].nodes['p1-discovery'].mcp.map(item => item.server), ['yunxiao', 'figma'], '团队声明保留在流程资源集');
    assert.deepEqual(preview.flowResources['front-end'].nodes['p1-discovery'].resourceInstructions.map(item => item.resource), ['brainstorming', 'yunxiao', 'figma']);
    assert.deepEqual(preview.flowResources['front-end'].nodes['p2-summary'].skills, ['api-contract', 'gitnexus']);
    assert.deepEqual(preview.flowResources['front-end'].nodes['p2-summary'].mcp.map(item => item.server), ['lm-swagger']);
    assert.deepEqual(preview.removed, []);
    assert.ok(!preview.actions.some(item => item.includes('api-contract')), '未选择的资源不应提示补装');
    await applyInit(project, preview);
    const flow = parse(await readFile(path.join(project, '.spec', 'flows', 'front-end.yaml'), 'utf8'));
    const summary = flow.nodes.find(node => node.id === 'p2-summary');
    assert.ok(summary.resources.items.filter(i=>i.type==='skill').some(skill => (typeof skill === 'string' ? skill : skill.name) === 'api-contract'), '源流程保留团队资源声明');
    const discovery = flow.nodes.find(node => node.id === 'p1-discovery');
    assert.equal(discovery.interactions, undefined, '源流程不在 lifecycle 外重复写交互');
    assert.equal(discovery.lifecycle.start.interactions.find(i=>i.when['answers.resources']==='mcp:yunxiao').id, 'yunxiaoWorkItemId', '资源输入根据所选 MCP 生效');
    const effectiveFlow = parse(await readFile(path.join(project, '.spec', '.cache', 'flow', 'front-end.yaml'), 'utf8'));
    assert.ok(effectiveFlow.nodes.some(node => node.id === 'p2-document'), '初始化生成可执行流程缓存');
    const effectiveDiscovery = effectiveFlow.nodes.find(node => node.id === 'p1-discovery');
    assert.equal(effectiveDiscovery.interactions, undefined, '缓存不把规范化字段写回 lifecycle 外');
    assert.equal(effectiveDiscovery.lifecycle.start.interactions.find(i=>i.when['answers.resources']==='mcp:yunxiao').id, 'yunxiaoWorkItemId', '缓存保留 MCP 专属输入');
    const teamConfig = parse(await readFile(path.join(project, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(teamConfig.resources.skills, ['brainstorming']);
    assert.deepEqual(teamConfig.resources.mcps, ['yunxiao']);

    const swaggerProject = path.join(root, 'selected-swagger');
    await mkdir(swaggerProject, { recursive: true });
    const swaggerPreview = await previewInit(swaggerProject, {
      ...selection,
      selectedResources: { skills: ['brainstorming'], mcps: ['lm-swagger'] },
    });
    assert.deepEqual(swaggerPreview.flowResources['front-end'].nodes['p2-summary'].mcp.map(item => item.server), ['lm-swagger']);
    assert.ok(!swaggerPreview.removed.some(item => item.name === 'lm-swagger'));
    await applyInit(swaggerProject, swaggerPreview);
    const swaggerFlow = parse(await readFile(path.join(swaggerProject, '.spec', '.cache', 'flow', 'front-end.yaml'), 'utf8'));
    assert.equal(swaggerFlow.nodes.find(node => node.id === 'p2-summary').resources.items.find(item => item.type==='mcp' && item.name === 'lm-swagger').name, 'lm-swagger');

    const original = 'version: 2\nname: custom\nvariables: { skill: api-contract, server: swagger }\nnodes:\n  - id: a\n    type: agent\n    resources: { mode: all, items: [{ type: skill, name: "{flow.skill}" }, { type: mcp, name: "{flow.server}" }] }\n';
    const existingFlow = path.join(existing, '.spec', 'flows', 'custom.yaml');
    await writeFile(existingFlow, original);
    const conflict = await previewInit(existing, { flows: ['custom'], defaultFlow: 'custom', agentsMd: 'skip', templates: 'skip', selectedResources: { skills: [], mcps: [] } });
    assert.deepEqual(conflict.removed, [], '已有流程资源声明不受本机选择影响');
    assert.deepEqual(conflict.flowResources.custom.nodes.a, { skills: ['api-contract'], mcp: [{ server: 'swagger' }], resourceInstructions: [] });
    await applyInit(existing, conflict);
    assert.equal(await readFile(existingFlow, 'utf8'), original);
    const existingConfig = parse(await readFile(path.join(existing, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(existingConfig.flowResources.custom.nodes.a, { skills: ['api-contract'], mcp: [{ server: 'swagger' }], resourceInstructions: [] });
  } finally {
    for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await cleanupWorkspace(root);
  }
});
