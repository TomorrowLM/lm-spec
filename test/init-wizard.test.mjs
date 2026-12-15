import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));

test('交互初始化先选模板和资源，取消不写入，确认后只保存选中的资源', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-wizard-'));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills'), LM_SPEC_MCP_CONFIG: path.join(root, 'absent.json') };
  // 页面流程、明确不接入任何技能/MCP、模块功能说明、指定文档根目录、注入 AGENTS.md。
  const input = answer => ['none', 'front-end', 'none', 'module', 'docs-custom', 'inject', 'project', 'none', 'none', 'local', answer].join('\n');
  const run = answer => spawnSync(process.execPath, [bin, 'init', '--cwd', project, '--interactive'], { env, input: input(answer), encoding: 'utf8', timeout: 15000 });
  try {
    const cancel = run('no');
    assert.equal(cancel.status, 0, cancel.stderr);
    assert.match(cancel.stdout, /选择.*流程/);
    assert.match(cancel.stdout, /选择.*技能/);
    assert.match(cancel.stdout, /选择.*MCP/);
    assert.match(cancel.stdout, /已取消/);
    await assert.rejects(() => stat(path.join(project, '.spec')), { code: 'ENOENT' });

    const confirmed = run('yes');
    assert.equal(confirmed.status, 0, confirmed.stderr);
    assert.match(confirmed.stdout, /初始化完成/);
    const config = parse(await readFile(path.join(project, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(config.resources.skills, []);
    assert.deepEqual(config.resources.mcps, []);
    assert.equal(config.features.mode, 'module');
    const settings = parse(await readFile(path.join(project, '.spec', 'project.yaml'), 'utf8'));
    assert.equal(settings.output.root, 'docs-custom');
    // 公共 lm-spec 技能不依赖 AGENTS.md 选项，默认初始化都会安装。
    assert.match(await readFile(path.join(root, 'skills', 'lm-spec', 'SKILL.md'), 'utf8'), /name: lm-spec/);
    const flow = await readFile(path.join(project, '.spec', '.cache', 'flow', 'front-end.yaml'), 'utf8');
    assert.doesNotMatch(flow, /gitnexus|server:\s*(figma|lm-swagger|yunxiao)/);
    assert.ok(await stat(path.join(project, 'AGENTS.md')));
  } finally {
    await cleanupWorkspace(root);
  }
});

test('交互初始化注入 AGENTS.md 指引并安装公共技能', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-wizard-inject-'));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, 'AGENTS.md'), '# 原有规则\n请保留。\n');
  const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills') };
  const input = ['none', 'standard', 'none', 'module', 'docs', 'inject', 'project', 'none', 'none', 'local', 'yes'].join('\n');
  const result = spawnSync(process.execPath, [bin, 'init', '--cwd', project, '--interactive'], { env, input, encoding: 'utf8', timeout: 15000 });
  try {
    assert.equal(result.status, 0, result.stderr);
    const content = await readFile(path.join(project, 'AGENTS.md'), 'utf8');
    assert.match(content, /# 原有规则/);
    assert.match(content, /lm-spec:begin/);
    assert.match(await readFile(path.join(root, 'skills', 'lm-spec', 'SKILL.md'), 'utf8'), /name: lm-spec/);
    const user = parse(await readFile(path.join(project, '.spec', 'user.yaml'), 'utf8'));
    const config = parse(await readFile(path.join(project, '.spec', 'config.yaml'), 'utf8'));
    // agentsMd 只影响 AGENTS.md 本体；注入效果由上方内容断言覆盖，这里校验分层格式与团队资源集。
    assert.equal(user.version, 2);
    assert.ok(Array.isArray(config.resources.skills) && Array.isArray(config.resources.mcps));
  } finally { await cleanupWorkspace(root); }
});

test('交互初始化可选择不改动 AGENTS.md', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-wizard-agents-skip-'));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  await writeFile(path.join(project, 'AGENTS.md'), '# 用户已有约定\n请完全保留。\n');
  const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills') };
  const input = ['none', 'standard', 'none', 'module', 'docs', 'skip', 'project', 'none', 'none', 'local', 'yes'].join('\n');
  const result = spawnSync(process.execPath, [bin, 'init', '--cwd', project, '--interactive'], { env, input, encoding: 'utf8', timeout: 15000 });
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.equal(await readFile(path.join(project, 'AGENTS.md'), 'utf8'), '# 用户已有约定\n请完全保留。\n');
  } finally { await cleanupWorkspace(root); }
});

test('交互向导用项目变量解析已存在的项目流程', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-wizard-vars-'));
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'version: 1\nflows:\n  enabled: [standard]\n  default: standard\nvariables:\n  skill: custom-skill\n');
    await writeFile(path.join(root, '.spec', 'flows', 'standard.yaml'), 'name: standard\nnodes:\n  - id: task\n    type: agent\n    prerequisites:\n      skills: ["{project.skill}"]\n');
    const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills') };
    const input = ['none', 'standard', 'none', 'module', 'docs', 'inject', 'project', 'none', 'none', 'local', 'no'].join('\n');
    const result = spawnSync(process.execPath, [bin, 'init', '--cwd', root, '--interactive'], { env, input, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /custom-skill \[推荐\]/);
    assert.match(result.stdout, /已取消/);
  } finally { await cleanupWorkspace(root); }
});

test('技能候选只来自清单不扫本地目录；本地技能可手动输入接入，MCP 同理', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-wizard-local-'));
  try {
    await mkdir(path.join(root, '.agents', 'skills', 'custom-skill'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'custom-skill', 'SKILL.md'), '# custom\n');
    await mkdir(path.join(root, '.vscode'), { recursive: true });
    await writeFile(path.join(root, '.vscode', 'mcp.json'), JSON.stringify({ servers: { 'custom-mcp': { command: 'node' } } }));
    const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills') };
    // 技能候选列表来自资源清单（远程 lm-skill 登记），本地目录里的 custom-skill 不出现在编号列表中；
    // 但向导支持输入清单外名称，本地已存在的技能照样探测通过并接入。
    const input = ['none', 'standard', 'none', 'module', 'docs', 'inject', 'project', 'custom-skill', 'none', 'none', 'custom-mcp', 'local', 'yes'].join('\n');
    const result = spawnSync(process.execPath, [bin, 'init', '--cwd', root, '--interactive'], { env, input, encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.stderr);
    // 编号候选行不含本地技能（输入回显与后续日志中允许出现该名字）。
    const optionLines = result.stdout.split('\n').filter(line => /^\s*\d+\.\s/.test(line));
    assert.ok(!optionLines.some(line => line.includes('custom-skill')), '本地技能不应进入候选列表');
    assert.ok(optionLines.some(line => line.includes('brainstorming')), '清单技能应进入候选列表');
    // 嵌套子技能随父技能目录一起安装，不单独占候选项。
    assert.ok(!optionLines.some(line => /gitnexus-|apifox-cli/.test(line)), '嵌套子技能不应单独列出');
    const config = parse(await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(config.resources.skills, ['custom-skill']);
    assert.deepEqual(config.resources.mcps, []);
  } finally { await cleanupWorkspace(root); }
});

test('向导可多选 Agent 工具并写入同一缺失 MCP', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-wizard-agents-'));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'skills'), LM_SPEC_MCP_CONFIG: path.join(root, 'absent.json') };
  const input = ['copilot,cursor', 'front-end', 'none', 'module', 'docs', 'inject', 'project', 'none', 'gitnexus', 'project', 'project', 'gitnexus', 'local', 'yes', 'yes', 'yes', 'yes'].join('\n');
  const result = spawnSync(process.execPath, [bin, 'init', '--cwd', project, '--interactive'], { env, input, encoding: 'utf8', timeout: 15000 });
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /选择用于配置技能与 MCP 的 Agent 工具/);
    assert.deepEqual(JSON.parse(await readFile(path.join(project, '.vscode', 'mcp.json'), 'utf8')).servers.gitnexus.args, ['gitnexus@1.6.12', 'mcp']);
    assert.deepEqual(JSON.parse(await readFile(path.join(project, '.cursor', 'mcp.json'), 'utf8')).mcpServers.gitnexus.args, ['gitnexus@1.6.12', 'mcp']);
    const config = parse(await readFile(path.join(project, '.spec', 'config.yaml'), 'utf8'));
    assert.deepEqual(config.resources.mcps, ['gitnexus']);
  } finally { await cleanupWorkspace(root); }
});
