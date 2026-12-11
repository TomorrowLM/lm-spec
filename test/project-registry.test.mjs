import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { registerProject, projectRegistryFile } from '../dist/project/workbench/registry.js';

test('项目级 CLI 并发登记到 ~/.lm-spec/cache/projects.json 且不以 config agent 分类', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-registry-home-'));
  const roots = await Promise.all(['alpha', 'beta'].map(async name => {
    const root = await mkdtemp(path.join(os.tmpdir(), `lm-spec-${name}-`));
    await mkdir(path.join(root, '.spec'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), `agents:\n  default: codex\n`, 'utf8');
    return root;
  }));
  try {
    const env = { LM_SPEC_HOME: home };
    await Promise.all([registerProject(roots[0], env), registerProject(roots[1], env), registerProject(roots[0], env)]);
    const file = projectRegistryFile(env);
    assert.equal(file, path.join(home, 'cache', 'projects.json'));
    const registry = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(registry.schemaVersion, 1);
    assert.deepEqual(registry.projects.map(item => item.root).sort(), [...roots].sort());
    assert.ok(registry.projects.every(item => item.name && item.lastSeenAt));
    assert.ok(registry.projects.every(item => !Object.hasOwn(item, 'agent')), '索引不应使用 config 的默认 agent');
  } finally {
    await Promise.all(roots.map(root => cleanupWorkspace(root)));
    await cleanupWorkspace(home);
  }
});
