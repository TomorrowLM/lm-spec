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
      await writeFile(path.join(fakebin, 'npx.cmd'), '@echo off\r\nsetlocal enabledelayedexpansion\r\necho %*>> "%LM_TEST_NPX_LOG%"\r\necho STORAGE=!GITNEXUS_STORAGE_PATH!>> "%LM_TEST_NPX_LOG%"\r\nif "%LM_TEST_NPX_MODE%"=="download-fails" exit /b 7\r\nif "%LM_TEST_NPX_MODE%"=="analysis-fails" if "%3"=="analyze" exit /b 7\r\nif "%LM_TEST_NPX_MODE%"=="fts-missing" if "%3"=="analyze" echo FTS extension unavailable; full-text/BM25 search is disabled\r\nexit /b 0\r\n');
    } else {
      await writeFile(path.join(fakebin, 'npx'), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$LM_TEST_NPX_LOG"\nprintf "STORAGE=%s\\n" "$GITNEXUS_STORAGE_PATH" >> "$LM_TEST_NPX_LOG"\n[ "$LM_TEST_NPX_MODE" = download-fails ] && exit 7\n[ "$LM_TEST_NPX_MODE" = analysis-fails ] && [ "$3" = analyze ] && exit 7\n[ "$LM_TEST_NPX_MODE" = fts-missing ] && [ "$3" = analyze ] && echo "FTS extension unavailable; full-text/BM25 search is disabled"\n[ "$LM_TEST_NPX_MODE" = noisy-ok ] && [ "$3" = analyze ] && echo \'{"level":40,"msg":"diagnostic"}\'\nexit 0\n', { mode: 0o755 });
    }
    const env = { ...process.env, APPDATA: path.join(root, 'appdata'), PATH: `${fakebin}${path.delimiter}${process.env.PATH}`, LM_TEST_NPX_LOG: log,
      LM_TEST_NPX_MODE: 'ok', LM_SPEC_SHARED_SKILLS: path.join(root, 'shared') };
    // 外层 shell 若已设该变量，会让"默认不注入"的断言失真，必须清掉。
    delete env.GITNEXUS_STORAGE_PATH;
    delete env.GITNEXUS_STORAGE_ROOT;
    const run = (args, custom = env) => spawnSync(process.execPath, [bin, 'init', '--cwd', project, '--skills', 'gitnexus', ...args], { encoding: 'utf8', env: custom });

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
    const executedJson = JSON.parse(executed.stdout);
    assert.equal(executedJson.gitnexus.status, 'succeeded');
    assert.match(await readFile(log, 'utf8'), /--no-install\s+gitnexus@1\.6\.12\s+analyze\s+--index-only/);
    const agents = await readFile(path.join(project, 'AGENTS.md'), 'utf8');
    assert.match(agents, /已有指令/);
    assert.match(agents, /lm-spec:begin/);
    // 默认沿用 GitNexus 原生位置：不注入 GITNEXUS_STORAGE_PATH，报告给出 <root>/.gitnexus。
    assert.equal(path.resolve(executedJson.gitnexus.storagePath), path.resolve(project, '.gitnexus'));
    const executedLog = await readFile(log, 'utf8');
    const storages = executedLog.split(/\r?\n/).filter(line => line.startsWith('STORAGE=')).map(line => line.slice('STORAGE='.length).trim());
    assert.ok(storages.length >= 2, '假 npx 应记录每次调用的存储路径变量');
    for (const value of storages) assert.equal(value, '', '默认解析不应注入存储路径变量');

    // 显式指定项目内相对路径时按指定位置注入。
    await writeFile(log, '');
    const custom = run(['--gitnexus-index', 'yes', '--gitnexus-storage', '.spec/.gitnexus']);
    assert.equal(custom.status, 0, custom.stderr);
    assert.equal(path.resolve(JSON.parse(custom.stdout).gitnexus.storagePath), path.resolve(project, '.spec', '.gitnexus'));
    assert.match(await readFile(log, 'utf8'), /STORAGE=.*[/\\]\.spec[/\\]\.gitnexus/);

    // 传原生默认名等同省略参数，不注入变量。
    await writeFile(log, '');
    const native = run(['--gitnexus-index', 'yes', '--gitnexus-storage', '.gitnexus']);
    assert.equal(native.status, 0, native.stderr);
    assert.equal(path.resolve(JSON.parse(native.stdout).gitnexus.storagePath), path.resolve(project, '.gitnexus'));
    const nativeLog = await readFile(log, 'utf8');
    for (const line of nativeLog.split(/\r?\n/).filter(item => item.startsWith('STORAGE='))) assert.equal(line.slice('STORAGE='.length).trim(), '');

    // 超出工作区的索引目录直接失败，不启动解析。
    const beforeEscaped = await readFile(log, 'utf8');
    const escaped = run(['--gitnexus-index', 'yes', '--gitnexus-storage', '../outside']);
    assert.notEqual(escaped.status, 0);
    const escapedJson = JSON.parse(escaped.stdout);
    assert.equal(escapedJson.gitnexus.status, 'failed');
    assert.match(escapedJson.gitnexus.message, /索引目录无效/);
    assert.equal(await readFile(log, 'utf8'), beforeEscaped, '路径无效时不应调用 gitnexus');

    const noSearch = run(['--gitnexus-index', 'yes'], { ...env, LM_TEST_NPX_MODE: 'fts-missing' });
    assert.equal(noSearch.status, 0, noSearch.stderr);
    assert.equal(JSON.parse(noSearch.stdout).gitnexus.status, 'succeeded');
    assert.match(JSON.parse(noSearch.stdout).warnings.join(' '), /全文|BM25/);

    // 成功结果只保留状态与索引位置；GitNexus 大量诊断输出不放进 init JSON。
    const noisy = run(['--gitnexus-index', 'yes'], { ...env, LM_TEST_NPX_MODE: 'noisy-ok' });
    assert.equal(noisy.status, 0, noisy.stderr);
    const noisyJson = JSON.parse(noisy.stdout).gitnexus;
    assert.equal(noisyJson.status, 'succeeded');
    assert.equal(noisyJson.detail, undefined);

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
    const env = { ...process.env, APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'empty-skills') };
    const noSelection = path.join(root, 'standard');
    const missing = path.join(root, 'missing');
    const flowProject = path.join(root, 'flow');
    for (const dir of [noSelection, missing, flowProject]) await mkdir(dir, { recursive: true });
    const run = (dir, args) => spawnSync(process.execPath, [bin, 'init', '--cwd', dir, ...args], { encoding: 'utf8', env });
    const plain = run(noSelection, []);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(JSON.parse(plain.stdout).gitnexus, undefined);
    const notApplied = run(noSelection, ['--flows', 'front-end', '--default-flow', 'front-end']);
    assert.equal(notApplied.status, 0, notApplied.stderr);
    // config.yaml 按本次选择重写，front-end 流程生效并声明 gitnexus；该目录无 gitnexus 技能 → 资源不可用，不执行解析。
    assert.equal(JSON.parse(notApplied.stdout).gitnexus.status, 'unavailable', '覆盖后的 front-end 流程声明 gitnexus，技能缺失应报不可用');
    const absent = run(missing, ['--skills', 'gitnexus', '--gitnexus-index', 'yes']);
    assert.equal(absent.status, 0, absent.stderr);
    assert.equal(JSON.parse(absent.stdout).gitnexus.status, 'unavailable');

    await mkdir(path.join(flowProject, '.agents', 'skills', 'gitnexus'), { recursive: true });
    await writeFile(path.join(flowProject, '.agents', 'skills', 'gitnexus', 'SKILL.md'), '# GitNexus\n');
    const flow = run(flowProject, ['--flows', 'front-end', '--default-flow', 'front-end']);
    assert.equal(flow.status, 0, flow.stderr);
    assert.equal(JSON.parse(flow.stdout).gitnexus.status, 'pending');
    // config.yaml 按本次选择重写为 standard；未启用的 front-end 副本不再参与 GitNexus 判断。
    const existing = run(flowProject, []);
    assert.equal(existing.status, 0, existing.stderr);
    assert.equal(JSON.parse(existing.stdout).gitnexus, undefined);
  } finally {
    await cleanupWorkspace(root);
  }
});
