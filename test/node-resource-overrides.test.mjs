import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { parse } from 'yaml';
import { loadProject } from '../dist/project/config/index.js';
import { refreshCache } from '../dist/project/config/cache.js';
import { collectFlowResources, previewSync } from '../dist/project/sync/index.js';
import { previewInit } from '../dist/project/init/index.js';

test('缺少 prerequisites 的节点不保留资源专属指令，通用指令不变', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-orphan-instructions-'));
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'flows', 'custom.yaml'), 'version: 2\nname: custom\nnodes:\n  - id: work\n    type: agent\n    instructions: 编写技术方案\n    resources: { mode: all, items: [{ type: skill, name: gitnexus, instructions: 分析代码 }] }\n');
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'version: 2\nflows: {enabled: [custom], default: custom}\nfeatures: {mode: module}\noutput: {root: docs, features: {dir: features}, design: {dir: design}}\nresources: {skills: [], mcps: []}\n');
    const project = await loadProject(root);
    await refreshCache(root);
    const cached = parse(await readFile(path.join(root, '.spec', '.cache', 'flow', 'custom.yaml'), 'utf8'));
    assert.equal(project.flows.custom.nodes[0].instructions, '编写技术方案');
    assert.deepEqual(project.flows.custom.nodes[0].resourceInstructions, []);
    assert.equal(cached.nodes[0].instructions, '编写技术方案');
    assert.deepEqual(cached.nodes[0].resources.items, []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('个人节点资源和指令同步到缓存及执行流程，保留未覆盖的 MCP 元数据', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-node-resources-'));
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'flows', 'custom.yaml'), 'version: 2\nname: custom\nnodes:\n  - id: work\n    type: agent\n    instructions: 完成契约核对\n    resources: { mode: all, items: [{ type: skill, name: old }, { type: mcp, name: api, required: true, tools: [get] }] }\n');
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'version: 2\nflows: { enabled: [custom], default: custom }\nfeatures: { mode: module }\noutput: { root: docs, features: { dir: features }, design: { dir: design } }\nresources: { skills: [old, new], mcps: [api] }\nflowResources:\n  custom:\n    nodes:\n      work:\n        skills: [old]\n        mcp: [api]\n');
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nflowResources:\n  custom:\n    nodes:\n      work:\n        skills:\n          - name: new\n            instructions: 使用新技能核对契约\n');
    const project = await loadProject(root);
    await refreshCache(root);
    const cached = parse(await readFile(path.join(root, '.spec', '.cache', 'flow', 'custom.yaml'), 'utf8'));
    const effective = project.flows.custom.nodes[0];
    assert.deepEqual(effective.prerequisites.skills, ['new']);
    assert.deepEqual(effective.prerequisites.mcp, [{ server: 'api', required: true, tools: ['get'] }]);
    assert.match(JSON.stringify(effective.resourceInstructions), /使用新技能核对契约/);
    assert.deepEqual(cached.nodes[0].resources.items.filter(item => item.type === 'skill'), [{ type: 'skill', name: 'new', instructions: '使用新技能核对契约' }]);
    assert.deepEqual(cached.nodes[0].resources.items.filter(item => item.type === 'mcp'), [{ type: 'mcp', name: 'api', required: true, tools: ['get'] }]);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('模板资源专属指令进入团队配置并随个人资源移除', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-template-instructions-'));
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'flows', 'custom.yaml'), 'version: 2\nname: custom\nnodes:\n  - id: work\n    type: agent\n    resources: { mode: all, items: [{type: skill, name: alpha, instructions: 技能指引}, {type: mcp, name: api, required: true, tools: [get], instructions: 接口指引}] }\n');
    const scan = await collectFlowResources(root, ['custom']);
    const node = scan.flowResources.custom.nodes.work;
    assert.equal(node.resourceInstructions.length, 2);
    assert.deepEqual(node.mcp[0], {server: 'api', required: true, tools: ['get']});
    await writeFile(path.join(root, '.spec', 'config.yaml'), `version: 2\nflows: {enabled: [custom], default: custom}\nfeatures: {mode: module}\noutput: {root: docs, features: {dir: features}, design: {dir: design}}\nresources: {skills: [alpha], mcps: [api]}\nflowResources: ${JSON.stringify(scan.flowResources)}\n`);
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nflowResources:\n  custom:\n    nodes:\n      work:\n        skills: []\n');
    const nodeResult = (await loadProject(root)).flows.custom.nodes[0];
    assert.deepEqual(nodeResult.resourceInstructions.map(x => x.resource), ['api']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('同步流程保留团队节点资源专属指令，重新初始化保留个人节点定制', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-node-sync-'));
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'flows', 'custom.yaml'), 'version: 2\nname: custom\nnodes:\n  - id: work\n    type: agent\n    resources: { mode: all, items: [{type: skill, name: old}, {type: mcp, name: api, required: true, tools: [get]}] }\n');
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'version: 2\nflows: {enabled: [custom], default: custom}\nfeatures: {mode: module}\noutput: {root: docs, features: {dir: features}, design: {dir: design}}\nresources: {skills: [old], mcps: [api]}\nflowResources:\n  custom:\n    nodes:\n      work:\n        skills: [{name: old, instructions: 技能指引}]\n        mcp: [{server: api, required: true, tools: [get], instructions: 接口指引}]\n');
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nflowResources:\n  custom:\n    nodes:\n      work:\n        skills: [personal]\n');
    const sync = parse((await previewSync(root)).content);
    assert.equal(sync.flowResources.custom.nodes.work.skills[0].instructions, '技能指引');
    assert.equal(sync.flowResources.custom.nodes.work.mcp[0].instructions, '接口指引');
    const init = await previewInit(root, { flows: ['custom'], defaultFlow: 'custom', agentsMd: 'skip', templates: 'skip' });
    const userFile = init.files.find(item => item.path === '.spec/user.yaml');
    assert.equal(userFile.action, 'overwrite');
    assert.match(userFile.content, /skills: \[ personal \]/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
