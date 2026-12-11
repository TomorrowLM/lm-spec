import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const bin = path.resolve('bin/lm-spec.js');
const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LM_SPEC_SHARED_SKILLS', 'LM_SPEC_AGENTS'];

/** 测试一律隔离本机目录，避免读真实技能库、宿主配置或 VS Code profile。 */
function env(root) {
  return {
    ...process.env,
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    APPDATA: path.join(root, 'appdata'),
    LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills'),
    LM_SPEC_SKILL_SOURCE_DIR: 'D:/LM/lm-skills',
  };
}

function restore(previous) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

/** 统一包装子进程结果：spawnSync 没有 text 字段，这里拼 stdout 与 stderr。 */
function run(root, args, input) {
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8', input: input?.join('\n'), env: env(root), timeout: 20000 });
  return { ...result, text: `${result.stdout ?? ''}${result.stderr ?? ''}` };
}

async function initializedRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-resource-'));
  await mkdir(path.join(root, '.spec'), { recursive: true });
  const result = run(root, ['init', '--flows', 'standard', '--default-flow', 'standard', '--features-mode', 'module', '--docs-root', 'docs']);
  assert.equal(result.status, 0, result.text);
  return root;
}

/** 非交互文本向导按固定顺序喂答案：沿用 config、选择 codex、项目技能、local 模式、codex 用户配置。 */
function resourceConfig(root) {
  return run(root, ['config', 'user'], ['yes', 'codex', '1', 'local', '1', 'yes']);
}

test('user config 保存 skillInstall 与 mcpTargets，保留注释和其他个人配置', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await initializedRoot();
  try {
    await writeFile(path.join(root, '.spec', 'user.yaml'), [
      '# 个人配置层注释，必须保留。',
      'version: 2',
      'resources:',
      '  skills: []',
      '  mcps: []',
      'flowResources: {}',
      'features:',
      '  mode: module',
      '',
    ].join('\n'));
    const result = resourceConfig(root);
    assert.equal(result.status, 0, result.text);
    const saved = parse(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'));
    assert.equal(saved.version, 2);
    assert.equal(saved.resources.skillInstall, 'project');
    assert.deepEqual(saved.resources.mcpTargets, [{ agent: 'codex', scope: 'shared' }]);
    assert.equal(saved.features.mode, 'module', '已有个人覆盖不应被改写');
    assert.ok((await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8')).includes('个人配置层注释'));
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('user config 幂等保存，old 单层格式和缺失 user.yaml 都先报错', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await initializedRoot();
  try {
    const first = resourceConfig(root);
    assert.equal(first.status, 0, first.text);
    const original = await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8');
    const second = resourceConfig(root);
    assert.equal(second.status, 0, second.text);
    assert.equal(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'), original);

    const legacy = path.join(root, 'legacy');
    await mkdir(path.join(legacy, '.spec'), { recursive: true });
    await writeFile(path.join(legacy, '.spec', 'user.yaml'), 'initialization: {}\n');
    const rejected = run(legacy, ['config', 'user'], ['yes', '', '', '', 'no']);
    assert.equal(rejected.status, 1, rejected.text);
    assert.match(rejected.text, /旧格式/);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('skill install 优先使用保存的 skillInstall，显式 --to 仍最高', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await initializedRoot();
  try {
    const result = resourceConfig(root);
    assert.equal(result.status, 0, result.text);
    await writeFile(path.join(root, '.spec', 'user.yaml'), (await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8')).replace('skillInstall: project', 'skillInstall: shared'), 'utf8');
    const install = run(root, ['skill', 'install', 'lm-spec', '--from', 'D:/LM/lm-skills']);
    assert.equal(install.status, 0, install.text);
    assert.match(install.text, /shared-skills\\\\lm-spec/);
    const explicit = run(root, ['skill', 'install', 'lm-spec', '--to', 'project', '--from', 'D:/LM/lm-skills']);
    assert.equal(explicit.status, 0, explicit.text);
    assert.match(explicit.text, /\.agents\\\\skills\\\\lm-spec/);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('init 把 skillInstall 团队默认写入 config.yaml，换机器无 user 覆盖仍生效', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-skillinstall-'));
  try {
    // init 选 shared：团队默认进 config.yaml（随 Git 分发）。
    const initialized = run(root, ['init', '--flows', 'standard', '--default-flow', 'standard', '--features-mode', 'module', '--skill-install', 'shared']);
    assert.equal(initialized.status, 0, initialized.text);
    const config = parse(await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8'));
    assert.equal(config.resources.skillInstall, 'shared');
    // 模拟换机器：user.yaml 是空模板（无个人覆盖），skill install 不带 --to 仍按团队默认走 shared。
    const install = run(root, ['skill', 'install', 'lm-spec', '--from', 'D:/LM/lm-skills']);
    assert.equal(install.status, 0, install.text);
    assert.match(install.text, /shared-skills/);
    // user config 保存个人 project 后，个人层覆盖团队默认。
    const saved = run(root, ['config', 'user'], ['yes', 'codex', 'project', 'local', '1', 'yes']);
    assert.equal(saved.status, 0, saved.text);
    const user = parse(await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'));
    assert.equal(user.resources.skillInstall, 'project');
    const override = run(root, ['skill', 'install', 'brainstorming', '--from', 'D:/LM/lm-skills']);
    assert.equal(override.status, 0, override.text);
    assert.match(override.text, /\.agents/);
    assert.ok(!/shared-skills/.test(JSON.parse(override.stdout).targetDir ?? ''), '个人覆盖后不应再装公共目录');
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('init 向导确认的 MCP 目标写入 config.yaml 团队默认，mcp config 换机器直接可用', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-mcptargets-'));
  try {
    // 向导：选 codex → standard（默认）→ 功能说明/目录/AGENTS/技能位置全默认 → 不接技能/MCP → codex 用户配置 → local → 确认。
    const wizard = run(root, ['init', '--interactive'], ['codex', 'standard', 'module', 'docs', 'inject', 'project', 'none', 'shared', 'none', 'local', 'yes']);
    assert.equal(wizard.status, 0, wizard.text);
    const config = parse(await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(config.resources.mcpTargets, [{ agent: 'codex', scope: 'shared' }]);
    // 模拟换机器：user.yaml 空模板，mcp config 不带参数仍按团队目标写入。
    const write = run(root, ['mcp', 'config', 'gitnexus']);
    assert.equal(write.status, 0, write.text);
    assert.match(await readFile(path.join(root, 'home', '.codex', 'config.toml'), 'utf8'), /\[mcp_servers\.gitnexus\]/);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('mcp config 无参数时按保存目标写入，显式 --agent 仍只写指定目标', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await initializedRoot();
  try {
    const result = resourceConfig(root);
    assert.equal(result.status, 0, result.text);
    const toml = path.join(root, 'home', '.codex', 'config.toml');
    const missing = run(root, ['mcp', 'config', 'gitnexus']);
    assert.equal(missing.status, 0, missing.text);
    assert.match(await readFile(toml, 'utf8'), /\[mcp_servers\.gitnexus\]/);
    const again = run(root, ['mcp', 'config', 'gitnexus']);
    assert.equal(again.status, 0, again.text);
    assert.match(again.text, /未重复写入/);

    const cursor = path.join(root, 'project', '.cursor');
    const cursorPath = path.join(root, '.cursor');
    const explicit = run(root, ['mcp', 'config', 'lm-swagger', '--agent', 'cursor', '--scope', 'project']);
    assert.equal(explicit.status, 0, explicit.text);
    assert.deepEqual(JSON.parse(await readFile(path.join(cursorPath, 'mcp.json'), 'utf8')).mcpServers['lm-swagger'].command, process.execPath);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('mcp config 未保存目标且没有显式参数时明确报错', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await initializedRoot();
  try {
    const result = run(root, ['mcp', 'config', 'gitnexus']);
    assert.equal(result.status, 1, result.text);
    assert.match(result.text, /config user/);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('init 向导把已保存 Agent、技能位置与 MCP 目标作为默认值', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await initializedRoot();
  try {
    const saved = resourceConfig(root);
    assert.equal(saved.status, 0, saved.text);
    const wizard = run(root, ['init', '--interactive'], ['', '', '', '', '', '', '', '', '', '', '', '', 'no', 'no', 'no', 'no', 'yes']);
    assert.equal(wizard.status, 0, wizard.text);
    assert.match(wizard.text, /codex\s*\[推荐\]/);
    assert.match(wizard.text, /1\. 安装到项目 .agents\/skills \(project\)/);
    assert.match(wizard.text, /1\. Codex 用户配置 \(shared\)/);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});


