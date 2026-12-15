import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));

test('--version 从包内 package.json 读取版本，独立安装时无需 dist', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-version-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = path.join(root, 'node_modules', 'lm-spec');
  const installedBin = path.join(packageRoot, 'bin', 'lm-spec.js');
  await mkdir(path.dirname(installedBin), { recursive: true });
  await copyFile(bin, installedBin);
  await copyFile(new URL('../package.json', import.meta.url), path.join(packageRoot, 'package.json'));
  const { version } = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));

  const result = spawnSync(process.execPath, [installedBin, '--version'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), `lm-spec ${version}`);
});

test('help presents project, task and document commands without project initialization', () => {
  const result = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  for (const name of ['init', 'setup', 'upgrade', 'doctor', 'task', 'feature', 'template']) {
    assert.match(result.stdout, new RegExp(`\\b${name}\\b`));
  }
  assert.doesNotMatch(result.stdout, /\\bupdate\\b/);
  for (const name of ['start', 'status', 'dispatch', 'submit', 'review']) assert.doesNotMatch(result.stdout, new RegExp(`\\b${name}\\b`));
});

test('unknown command reports an error and a nonzero exit status', () => {
  const result = spawnSync(process.execPath, [bin, 'not-a-command'], { encoding: 'utf8' });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /unknown|未知/i);
});

test('每个命令的 --help 在未初始化目录下可用', () => {
  const names = ['init', 'config', 'doctor', 'skill', 'catalog', 'agents', 'mcp', 'clean', 'task', 'feature', 'template', 'runtime'];
  for (const name of names) {
    const result = spawnSync(process.execPath, [bin, name, '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, `${name} --help 失败：${result.stderr}`);
    assert.match(result.stdout, new RegExp(`lm-spec ${name}`), `${name} 帮助缺少用法行`);
  }
  const unknown = spawnSync(process.execPath, [bin, 'not-a-command', '--help'], { encoding: 'utf8' });
  assert.notEqual(unknown.status, 0);
  for (const name of ['start', 'status', 'dispatch', 'submit', 'review', 'sync', 'user', 'update']) {
    const legacy = spawnSync(process.execPath, [bin, name], { encoding: 'utf8' });
    assert.notEqual(legacy.status, 0, `${name} 不应保留旧入口`);
  }
});
