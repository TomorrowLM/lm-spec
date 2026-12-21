import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { parse, parseDocument } from 'yaml';
import { establishInitialBaseline, syncBidirectional } from '../dist/project/sync/bidirectional.js';
import { refreshCache } from '../dist/project/config/cache.js';

// 双向同步仍是内部能力；CLI 不再提供已移除的 update 命令。
async function sync(root, direction) {
  try { return { status: 0, json: await syncBidirectional(root, direction) }; }
  catch (error) { return { status: 1, stderr: error.message }; }
}

test('双向同步保留节点外内容，双方同时改动时拒绝覆盖', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-bidirectional-'));
  const bin = path.resolve('bin/lm-spec.js');
  const run = (_command, direction) => sync(root, direction);
  const flowFile = path.join(root, '.spec', 'flows', 'custom.yaml');
  const configFile = path.join(root, '.spec', 'config.yaml');
  try {
    await mkdir(path.dirname(flowFile), { recursive: true });
    await writeFile(flowFile, 'version: 2\nname: custom\nnodes:\n  - id: work\n    type: agent\n    instructions: 保留业务说明\n    resources: { mode: all, items: [{ type: skill, name: alpha }] }\n');
    await writeFile(configFile, 'version: 2\nflows: {enabled: [custom], default: custom}\nfeatures: {mode: module}\noutput: {root: docs, features: {dir: features}, design: {dir: design}}\nresources: {skills: [alpha, beta, gamma], mcps: []}\nflowResources:\n  custom:\n    nodes:\n      work: { skills: [alpha], mcp: [] }\n');
    let result = await run('update', 'template');
    assert.equal(result.status, 0, result.stderr);
    await writeFile(configFile, (await readFile(configFile, 'utf8')).replace('skills:\n          - alpha', 'skills:\n          - beta'));
    result = await run('update', 'config');
    assert.equal(result.status, 0, result.stderr);
    let flow = parse(await readFile(flowFile, 'utf8'));
    assert.deepEqual(flow.nodes[0].resources.items.filter(item => item.type === 'skill').map(item => item.name), ['beta']);
    assert.equal(flow.nodes[0].instructions, '保留业务说明');
    await writeFile(flowFile, (await readFile(flowFile, 'utf8')).replace('beta', 'gamma'));
    const configDocument = parseDocument(await readFile(configFile, 'utf8'));
    configDocument.setIn(['flowResources', 'custom', 'nodes', 'work', 'skills'], ['alpha']);
    await writeFile(configFile, configDocument.toString());
    result = await run('update', 'template');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /冲突/);
    flow = parse(await readFile(flowFile, 'utf8'));
    assert.deepEqual(flow.nodes[0].resources.items.filter(item => item.type === 'skill').map(item => item.name), ['gamma']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('无共同基线且双方不一致时停止，预览不写文件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-bidirectional-first-'));
  const bin = path.resolve('bin/lm-spec.js');
  const run = (_command, direction) => sync(root, direction);
  const flow = path.join(root, '.spec', 'flows', 'custom.yaml');
  const config = path.join(root, '.spec', 'config.yaml');
  try {
    await mkdir(path.dirname(flow), { recursive: true });
    const flowBefore = 'version: 2\nname: custom\nnodes: [{id: work, type: agent, resources: {mode: all, items: [{type: skill, name: alpha}]}}]\n';
    const configBefore = 'version: 2\nflows: {enabled: [custom], default: custom}\nfeatures: {mode: module}\noutput: {root: docs, features: {dir: features}, design: {dir: design}}\nresources: {skills: [alpha, beta], mcps: []}\nflowResources: {custom: {nodes: {work: {skills: [beta], mcp: []}}}}\n';
    await writeFile(flow, flowBefore);
    await writeFile(config, configBefore);
    const result = await run('update', 'config');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /冲突.*缺少基线/);
    assert.equal(await readFile(flow, 'utf8'), flowBefore);
    assert.equal(await readFile(config, 'utf8'), configBefore);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('初始化建立基线，随后可把团队配置的修改同步到流程', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-bidirectional-init-'));
  const bin = path.resolve('bin/lm-spec.js');
  const run = (...args) => spawnSync(process.execPath, [bin, ...args, '--cwd', root], { encoding: 'utf8', env: { ...process.env, LM_SPEC_SHARED_SKILLS: path.join(root, 'shared') } });
  try {
    const init = run('init', '--flows', 'standard', '--default-flow', 'standard', '--skill-install', 'skip', '--agents-md', 'skip', '--gitnexus-index', 'no');
    assert.equal(init.status, 0, init.stderr);
    await establishInitialBaseline(root);
    const state = JSON.parse(await readFile(path.join(root, '.spec', 'sync-baseline.json'), 'utf8'));
    assert.equal(state.version, 1);
    const file = path.join(root, '.spec', 'config.yaml');
    const config = parseDocument(await readFile(file, 'utf8'));
    config.setIn(['flowResources', 'standard', 'nodes', 'discovery', 'skills'], ['brainstorming']);
    await writeFile(file, config.toString());
    const update = await sync(root, 'config');
    assert.equal(update.status, 0, update.stderr);
    const flow = parse(await readFile(path.join(root, '.spec', 'flows', 'standard.yaml'), 'utf8'));
    assert.deepEqual(flow.nodes.find(item => item.id === 'discovery').resources.items.filter(i=>i.type==='skill').map(skill => typeof skill === 'string' ? skill : skill.name), ['brainstorming']);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('团队配置同步保留 MCP 元数据和专属指令，个人覆盖不写入团队模板', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-bidirectional-mcp-'));
  const bin = path.resolve('bin/lm-spec.js');
  const run = (_command, direction) => sync(root, direction);
  const flow = path.join(root, '.spec', 'flows', 'custom.yaml');
  const configFile = path.join(root, '.spec', 'config.yaml');
  const userFile = path.join(root, '.spec', 'user.yaml');
  try {
    await mkdir(path.dirname(flow), { recursive: true });
    await writeFile(flow, 'version: 2\nname: custom\nnodes:\n  - id: work\n    type: agent\n    resources: { mode: all, items: [{type: mcp, name: api, required: true, tools: [get], instructions: 读取契约}, {type: tool, name: read}] }\n');
    await writeFile(configFile, 'version: 2\nflows: {enabled: [custom], default: custom}\nfeatures: {mode: module}\noutput: {root: docs, features: {dir: features}, design: {dir: design}}\nresources: {skills: [], mcps: [api]}\nflowResources: {custom: {nodes: {work: {skills: [], mcp: [{server: api, required: true, tools: [get]}], resourceInstructions: [{resource: api, instructions: 读取契约}]}}}}\n');
    const userBefore = 'version: 2\nflowResources: {custom: {nodes: {work: {mcp: []}}}}\n';
    await writeFile(userFile, userBefore);
    assert.equal((await run('update', 'template')).status, 0);
    const config = parseDocument(await readFile(configFile, 'utf8'));
    config.setIn(['flowResources', 'custom', 'nodes', 'work', 'mcp'], [{ server: 'api', required: false, tools: ['list'] }]);
    config.setIn(['flowResources', 'custom', 'nodes', 'work', 'resourceInstructions'], [{ resource: 'api', instructions: '列出契约' }, { resource: 'removed', instructions: '不应保留' }]);
    await writeFile(configFile, config.toString());
    const result = await run('update', 'config');
    assert.equal(result.status, 0, result.stderr);
    const node = parse(await readFile(flow, 'utf8')).nodes[0];
    assert.deepEqual(node.resources.items.find(item => item.type === 'mcp'), { type: 'mcp', name: 'api', required: false, tools: ['list'], instructions: '列出契约' });
    assert.ok(node.resources.items.some(item => item.type === 'tool' && item.name === 'read'));
    assert.deepEqual(parse(await readFile(configFile, 'utf8')).flowResources.custom.nodes.work.resourceInstructions, [{ resource: 'api', instructions: '列出契约' }]);
    assert.equal(await readFile(userFile, 'utf8'), userBefore);
    await refreshCache(root);
    const cached = parse(await readFile(path.join(root, '.spec', '.cache', 'flow', 'custom.yaml'), 'utf8')).nodes[0];
    assert.deepEqual(cached.resources.items.filter(item => item.type === 'mcp'), []);
    assert.ok(!Object.hasOwn(cached, 'resourceInstructions'));
  } finally { await rm(root, { recursive: true, force: true }); }
});
