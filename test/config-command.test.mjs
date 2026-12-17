import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const bin = path.resolve('bin/lm-spec.js');

function cli(root, ...args) {
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8', env: { ...process.env, APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills') } });
  let json; try { json = JSON.parse(result.stdout); } catch { /* 文本输出 */ }
  return { status: result.status, text: `${result.stdout}${result.stderr}`, json };
}

test('config 输出 user.yaml 覆盖后的生效配置，AI 无需自己合并', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-config-cmd-'));
  try {
    assert.equal(cli(root, 'init', '--flows', 'standard', '--default-flow', 'standard', '--docs-root', 'docs').status, 0);
    // 旧 page/module 设置不再进入生效配置；本机流程覆盖仍生效。
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nfeatures:\n  mode: page\nflows:\n  enabled:\n    - standard\n  default: standard\n', 'utf8');

    const result = cli(root, 'config', '--json');
    assert.equal(result.status, 0, result.text);
    assert.equal(result.json.features, undefined);
    assert.equal(result.json.guide.dir, 'guide');
    assert.equal(result.json.flows.default, 'standard');
    assert.equal(result.json.docsRoot, 'docs');
    assert.equal(result.json.legacy, false);
    assert.ok(Array.isArray(result.json.flows.enabled));

    // 文本模式同样给出可读结论。
    const text = cli(root, 'config');
    assert.equal(text.status, 0, text.text);
    assert.match(text.text, /项目指南：guide/);
  } finally { await cleanupWorkspace(root); }
});

test('config 在旧单层格式下仍返回生效值并标记 legacy', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-config-legacy-'));
  try {
    await mkdir(path.join(root, '.spec'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'flows:\n  enabled: [standard]\n  default: standard\noutput:\n  root: docs\n  features:\n    dir: features\n  changes:\n    dir: design\n', 'utf8');
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'features:\n  mode: page\ninitialization:\n  skills: [brainstorming]\n  mcps: []\nflowResources: {}\n', 'utf8');
    const result = cli(root, 'config', '--json');
    assert.equal(result.status, 0, result.text);
    assert.equal(result.json.legacy, true);
    assert.equal(result.json.features, undefined);
    assert.equal(result.json.guide.dir, 'guide');
    assert.deepEqual(result.json.resources.skills, ['brainstorming']);
  } finally { await cleanupWorkspace(root); }
});
