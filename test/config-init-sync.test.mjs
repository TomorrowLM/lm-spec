import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { previewInit, applyInit } from '../dist/init/index.js';
import { previewSync, applySync } from '../dist/sync/index.js';

test('初始化只创建已确认的缺失文件，保留已有 AGENTS.md 和配置', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-init-'));
  try {
    await writeFile(path.join(root, 'AGENTS.md'), '原有规则\n');
    const preview = await previewInit(root, {
      flows: ['standard'], defaultFlow: 'standard', skills: [], mcps: [],
      featuresMode: 'module', docsRoot: 'docs', agentsMd: 'use-existing',
    });
    assert.equal(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), '原有规则\n');
    await applyInit(root, preview);
    const config = parse(await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8'));
    const user = parse(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'));
    assert.deepEqual(config.flows, { enabled: ['standard'], default: 'standard' });
    assert.equal(user.features.mode, 'module');
    assert.equal(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), '原有规则\n');
    const second = await previewInit(root, {
      flows: ['page-development'], defaultFlow: 'page-development', skills: [], mcps: [],
      featuresMode: 'page', docsRoot: 'other', agentsMd: 'use-existing',
    });
    await applyInit(root, second);
    assert.deepEqual(parse(await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8')).flows, config.flows);
    assert.equal(parse(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8')).features.mode, 'module');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('同步已启用流程的技能和 MCP 名称，不修改其他选择或流程文件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-sync-'));
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'flows:\n  enabled: [custom]\n  default: custom\n');
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: page\ninitialization:\n  template: original\nflowResources:\n  other:\n    nodes: {}\n');
    const flow = 'name: custom\nnodes:\n  - id: design\n    type: agent\n    prerequisites:\n      skills: [api-contract]\n      mcp:\n        - server: swagger\n          tools: [get_swagger]\n          required: true\n';
    await writeFile(path.join(root, '.spec', 'flows', 'custom.yaml'), flow);
    const preview = await previewSync(root, 'custom');
    await applySync(root, preview);
    const user = parse(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'));
    assert.equal(user.features.mode, 'page');
    assert.equal(user.initialization.template, 'original');
    assert.deepEqual(user.flowResources.other, { nodes: {} });
    assert.deepEqual(user.flowResources.custom.nodes.design, { skills: ['api-contract'], mcp: ['swagger'] });
    assert.equal(await readFile(path.join(root, '.spec', 'flows', 'custom.yaml'), 'utf8'), flow);
    await assert.rejects(() => previewSync(root, 'disabled'), /未启用/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
