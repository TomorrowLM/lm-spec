import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { previewInit, applyInit } from '../dist/project/init/index.js';
import { previewSync, applySync } from '../dist/project/sync/index.js';

test('初始化重写 config.yaml 默认配置，保留已有 AGENTS.md 与个人层 user.yaml', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-init-'));
  try {
    await writeFile(path.join(root, 'AGENTS.md'), '原有规则\n');
    const preview = await previewInit(root, {
      flows: ['standard'], defaultFlow: 'standard', skills: [], mcps: [],
      docsRoot: 'docs', agentsMd: 'inject',
    });
    assert.match(await readFile(path.join(root, 'AGENTS.md'), 'utf8'), /原有规则/);
    await applyInit(root, preview);
    const config = parse(await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(config.flows, { enabled: ['standard'], default: 'standard' });
    assert.equal(config.features, undefined);
    const initialProject = parse(await readFile(path.join(root, '.spec', 'project.yaml'), 'utf8'));
    assert.equal(initialProject.output.guide.dir, 'guide');
    const agents = await readFile(path.join(root, 'AGENTS.md'), 'utf8');
    assert.match(agents, /原有规则/);
    assert.match(agents, /lm-spec:begin/);
    // 新版个人层只放真正的个人覆盖；第二次 init 应原样保留。
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nresources:\n  skillInstall: project\n', 'utf8');

    const second = await previewInit(root, {
      flows: ['front-end'], defaultFlow: 'front-end', skills: [], mcps: [],
      docsRoot: 'other', agentsMd: 'inject',
    });
    await applyInit(root, second);
    // config.yaml 是默认配置，直接按本次选择重写。
    const config2 = parse(await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(config2.flows, { enabled: ['front-end'], default: 'front-end' });
    const project = parse(await readFile(path.join(root, '.spec', 'project.yaml'), 'utf8'));
    assert.equal(project.output.root, 'other');
    assert.equal(project.output.guide.dir, 'guide');
    // user.yaml 新格式保留，个人技能安装偏好不被抹掉。
    const user2 = parse(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'));
    assert.equal(user2.resources.skillInstall, 'project');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('同步已启用流程的技能和 MCP 名称，不修改其他选择或流程文件', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-sync-'));
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'version: 2\nflows:\n  enabled: [custom]\n  default: custom\nflowResources:\n  other:\n    nodes: {}\n');
    const userBefore = '# 个人注释保留\nversion: 2\n';
    await writeFile(path.join(root, '.spec', 'user.yaml'), userBefore);
    const flow = 'version: 2\nname: custom\nnodes:\n  - id: design\n    type: agent\n    resources:\n      mode: all\n      items:\n        - { type: skill, name: api-contract }\n        - { type: mcp, name: swagger, tools: [get_swagger], required: true }\n';
    await writeFile(path.join(root, '.spec', 'flows', 'custom.yaml'), flow);
    const preview = await previewSync(root, 'custom');
    await applySync(root, preview);
    const config = parse(await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8'));
    assert.equal(config.features, undefined);
    assert.deepEqual(config.flowResources.other, { nodes: {} });
    assert.deepEqual(config.flowResources.custom.nodes.design, { skills: ['api-contract'], mcp: [{ server: 'swagger', tools: ['get_swagger'], required: true }], resourceInstructions: [] });
    assert.equal(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'), userBefore);
    assert.equal(await readFile(path.join(root, '.spec', 'flows', 'custom.yaml'), 'utf8'), flow);
    await assert.rejects(() => previewSync(root, 'disabled'), /未启用/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
