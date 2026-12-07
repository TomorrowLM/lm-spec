import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));

test('init 后 GitNexus 解析必须单独选择，并区分跳过、执行和失败', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-gitnexus-'));
  const fakebin = path.join(root, 'fakebin');
  const project = path.join(root, 'project');
  const log = path.join(root, 'npx.log');
  try {
    await mkdir(fakebin, { recursive: true });
    await mkdir(path.join(project, '.agents', 'skills', 'gitnexus'), { recursive: true });
    await writeFile(path.join(project, '.agents', 'skills', 'gitnexus', 'SKILL.md'), '# GitNexus\n');
    await writeFile(path.join(project, 'AGENTS.md'), '已有指令\n');
    if (process.platform === 'win32') {
      await writeFile(path.join(fakebin, 'npx.cmd'), '@echo off\r\necho %* >> "%LM_TEST_NPX_LOG%"\r\nif "%LM_TEST_NPX_MODE%"=="download-fails" exit /b 7\r\nif "%LM_TEST_NPX_MODE%"=="analysis-fails" if "%3"=="analyze" exit /b 7\r\nif "%LM_TEST_NPX_MODE%"=="fts-missing" if "%3"=="analyze" echo FTS extension unavailable; full-text/BM25 search is disabled\r\nexit /b 0\r\n');
    } else {
      await writeFile(path.join(fakebin, 'npx'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LM_TEST_NPX_LOG"\n[ "$LM_TEST_NPX_MODE" = download-fails ] && exit 7\n[ "$LM_TEST_NPX_MODE" = analysis-fails ] && [ "$3" = analyze ] && exit 7\n[ "$LM_TEST_NPX_MODE" = fts-missing ] && [ "$3" = analyze ] && echo "FTS extension unavailable; full-text/BM25 search is disabled"\nexit 0\n', { mode: 0o755 });
    }
    const env = { ...process.env, PATH: `${fakebin}${path.delimiter}${process.env.PATH}`, LM_TEST_NPX_LOG: log,
      LM_TEST_NPX_MODE: 'ok', LM_SPEC_SHARED_SKILLS: path.join(root, 'shared') };
    const run = (args, custom = env) => spawnSync(process.execPath, [bin, 'init', '--cwd', project, '--skills', 'gitnexus', '--yes', ...args], { encoding: 'utf8', env: custom });

    const pending = run([]);
    assert.equal(pending.status, 0, pending.stderr);
    assert.equal(JSON.parse(pending.stdout).gitnexus.status, 'pending');
    await assert.rejects(() => readFile(log), { code: 'ENOENT' });

    const skipped = run(['--gitnexus-index', 'no']);
    assert.equal(skipped.status, 0, skipped.stderr);
    assert.equal(JSON.parse(skipped.stdout).gitnexus.status, 'skipped');
    await assert.rejects(() => readFile(log), { code: 'ENOENT' });

    const executed = run(['--gitnexus-index', 'yes']);
    assert.equal(executed.status, 0, executed.stderr);
    assert.equal(JSON.parse(executed.stdout).gitnexus.status, 'succeeded');
    assert.match(await readFile(log, 'utf8'), /--no-install\s+gitnexus@1\.6\.12\s+analyze\s+--index-only/);
    assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), '已有指令\n');

    const noSearch = run(['--gitnexus-index', 'yes'], { ...env, LM_TEST_NPX_MODE: 'fts-missing' });
    assert.equal(noSearch.status, 0, noSearch.stderr);
    assert.equal(JSON.parse(noSearch.stdout).gitnexus.status, 'succeeded');
    assert.match(JSON.parse(noSearch.stdout).warnings.join(' '), /全文|BM25/);

    const failed = run(['--gitnexus-index', 'yes', '--gitnexus-download', 'yes'], { ...env, LM_TEST_NPX_MODE: 'analysis-fails' });
    assert.notEqual(failed.status, 0);
    assert.equal(JSON.parse(failed.stdout).gitnexus.status, 'failed');
    assert.equal(JSON.parse(failed.stdout).gitnexus.stage, 'analysis');
    assert.match(await readFile(log, 'utf8'), /--no-install\s+gitnexus@1\.6\.12\s+analyze\s+--index-only/);

    const downloadFailed = run(['--gitnexus-index', 'yes', '--gitnexus-download', 'yes'], { ...env, LM_TEST_NPX_MODE: 'download-fails' });
    assert.notEqual(downloadFailed.status, 0);
    assert.equal(JSON.parse(downloadFailed.stdout).gitnexus.stage, 'download');
    assert.match(await readFile(log, 'utf8'), /--yes\s+gitnexus@1\.6\.12\s+--version/);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('只有实际选择 GitNexus 才提供解析，缺失资源时不执行', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-gitnexus-selection-'));
  try {
    const env = { ...process.env, LM_SPEC_SHARED_SKILLS: path.join(root, 'empty-skills') };
    const noSelection = path.join(root, 'standard');
    const missing = path.join(root, 'missing');
    const flowProject = path.join(root, 'flow');
    for (const dir of [noSelection, missing, flowProject]) await mkdir(dir, { recursive: true });
    const run = (dir, args) => spawnSync(process.execPath, [bin, 'init', '--cwd', dir, '--yes', ...args], { encoding: 'utf8', env });
    const plain = run(noSelection, []);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(JSON.parse(plain.stdout).gitnexus, undefined);
    const notApplied = run(noSelection, ['--flows', 'page-development', '--default-flow', 'page-development']);
    assert.equal(notApplied.status, 0, notApplied.stderr);
    assert.equal(JSON.parse(notApplied.stdout).gitnexus, undefined, '已有 standard 配置未被覆盖，未应用的页面流程不能触发解析');
    const absent = run(missing, ['--skills', 'gitnexus', '--gitnexus-index', 'yes']);
    assert.equal(absent.status, 0, absent.stderr);
    assert.equal(JSON.parse(absent.stdout).gitnexus.status, 'unavailable');

    await mkdir(path.join(flowProject, '.agents', 'skills', 'gitnexus'), { recursive: true });
    await writeFile(path.join(flowProject, '.agents', 'skills', 'gitnexus', 'SKILL.md'), '# GitNexus\n');
    const flow = run(flowProject, ['--flows', 'page-development', '--default-flow', 'page-development']);
    assert.equal(flow.status, 0, flow.stderr);
    assert.equal(JSON.parse(flow.stdout).gitnexus.status, 'pending');
    // 已有实际流程仍生效，即使下次命令使用默认 standard。
    const existing = run(flowProject, []);
    assert.equal(existing.status, 0, existing.stderr);
    assert.equal(JSON.parse(existing.stdout).gitnexus.status, 'pending');
  } finally {
    await cleanupWorkspace(root);
  }
});
