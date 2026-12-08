import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { previewMcpConfig, applyMcpConfig, mcpConfigTarget } from '../dist/resources/mcp-config.js';
import { probeResources } from '../dist/resources/index.js';
import { parseJsonc } from '../dist/resources/jsonc.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

/**
 * 隔离宿主配置：HOME/USERPROFILE/APPDATA 全部指向临时目录，
 * 否则探测会读到真实机器上已配置的服务，导致判定与写入目标都失真。
 */
async function sandbox() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-mcpcfg-'));
  const project = path.join(root, 'project');
  await mkdir(project, { recursive: true });
  const hostFile = path.join(root, 'host-mcp.json');
  process.env.LM_SPEC_MCP_CONFIG = hostFile;
  process.env.LM_SPEC_SHARED_SKILLS = path.join(root, 'skills');
  const fakeHome = path.join(root, 'home');
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.APPDATA = path.join(fakeHome, 'AppData', 'Roaming');
  return { root, project, hostFile };
}

function restore(previous) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

const ENV_KEYS = ['LM_SPEC_MCP_CONFIG', 'LM_SPEC_SHARED_SKILLS', 'APPDATA', 'HOME', 'USERPROFILE'];

test('宿主位置全部来自 agents.yaml，codex 与 dsh 不支持项目级', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-target-'));
  try {
    assert.equal((await mcpConfigTarget(root, 'copilot', 'project')).file, path.join(root, '.vscode', 'mcp.json'));
    assert.equal((await mcpConfigTarget(root, 'copilot', 'project')).container, 'servers');
    assert.equal((await mcpConfigTarget(root, 'cursor', 'project')).file, path.join(root, '.cursor', 'mcp.json'));
    assert.equal((await mcpConfigTarget(root, 'codex', 'shared')).format, 'toml');
    assert.equal((await mcpConfigTarget(root, 'codex', 'shared')).tomlSection, 'mcp_servers');
    await assert.rejects(() => mcpConfigTarget(root, 'codex', 'project'), /没有项目级/);
    // DSH 的 MCP 是 profile 里的插件实例，没有项目级位置。
    assert.equal((await mcpConfigTarget(root, 'dsh', 'shared')).format, 'dsh-patch');
    assert.equal((await mcpConfigTarget(root, 'dsh', 'shared')).plugin, '@deepseek-ai/dsh-mcp-client');
    assert.match((await mcpConfigTarget(root, 'dsh', 'shared')).file, /\.dsh[\\/]profiles[\\/]headless[\\/]cordis\.patch\.yml$/);
    assert.match((await mcpConfigTarget(root, 'dsh', 'shared', process.env, 'web')).file, /profiles[\\/]web[\\/]/);
    await assert.rejects(() => mcpConfigTarget(root, 'dsh', 'project'), /没有项目级/);
    await assert.rejects(() => mcpConfigTarget(root, 'bogus', 'project'), /--agent/);
    await assert.rejects(() => mcpConfigTarget(root, 'copilot', 'bogus'), /--scope/);
    // shared 目标必须落在工作区之外。
    for (const agent of ['copilot', 'codex', 'dsh', 'cursor']) {
      const target = await mcpConfigTarget(root, agent, 'shared');
      assert.ok(!target.file.startsWith(root), `${agent} 的用户级配置不应在工作区内`);
    }
  } finally {
    await cleanupWorkspace(root);
  }
});

test('DSH 写入 cordis.patch.yml 的 insert 插件实例，原有条目保留且探测能认出', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const { root, project, hostFile } = await sandbox();
  try {
    await writeFile(hostFile, JSON.stringify({ servers: {} }));
    const target = await mcpConfigTarget(project, 'dsh', 'shared');
    assert.ok(target.file.startsWith(root), '目标必须落在临时 HOME 内');
    await mkdir(path.dirname(target.file), { recursive: true });
    const original = '- id: agent-default-model\n  config:\n    provider: magpie\n';
    await writeFile(target.file, original);

    const preview = await previewMcpConfig(project, 'gitnexus', 'dsh', 'shared');
    assert.equal(preview.target.format, 'dsh-patch');
    assert.ok(preview.content.startsWith(original), '原有 patch 条目应逐字保留');
    await applyMcpConfig(project, preview);

    const written = await readFile(target.file, 'utf8');
    const parsed = parse(written);
    assert.ok(Array.isArray(parsed), 'patch 顶层必须仍是数组');
    assert.deepEqual(parsed[0], { id: 'agent-default-model', config: { provider: 'magpie' } });
    const inserted = parsed[1].insert[0];
    assert.equal(inserted.name, '@deepseek-ai/dsh-mcp-client');
    assert.equal(inserted.id, 'mcp-gitnexus');
    assert.deepEqual(inserted.config, { serverName: 'gitnexus', transport: 'stdio', command: 'npx', args: ['gitnexus@1.6.12', 'mcp'] });

    const probe = await probeResources(project, [], ['gitnexus']);
    assert.equal(probe.mcps[0].missing, false, '写入后探测应命中');
    assert.ok(probe.mcps[0].found.some(hit => hit.host === 'dsh'));

    const again = await previewMcpConfig(project, 'gitnexus', 'dsh', 'shared');
    assert.equal(again.alreadyConfigured, true, '同名 serverName 不应重复插入');
    assert.equal(again.content, null);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('写入项目级 VS Code 配置后探测命中，原有服务与注释保留', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const { root, project, hostFile } = await sandbox();
  try {
    await writeFile(hostFile, JSON.stringify({ servers: {} }));
    await mkdir(path.join(project, '.vscode'), { recursive: true });
    const original = '{\n  // 保留这条注释\n  "servers": {\n    "existing": { "type": "stdio", "command": "keep" }\n  }\n}\n';
    await writeFile(path.join(project, '.vscode', 'mcp.json'), original);

    const before = await probeResources(project, [], ['gitnexus']);
    assert.equal(before.mcps[0].missing, true, '写入前应判缺失');

    const preview = await previewMcpConfig(project, 'gitnexus', 'copilot', 'project');
    assert.equal(preview.target.display, '.vscode/mcp.json');
    assert.deepEqual(preview.entry, { type: 'stdio', command: 'npx', args: ['gitnexus@1.6.12', 'mcp'] });
    assert.ok(preview.content.includes('gitnexus'));
    // 预览不写盘。
    assert.equal(await readFile(path.join(project, '.vscode', 'mcp.json'), 'utf8'), original);

    const result = await applyMcpConfig(project, preview);
    assert.equal(result.created, false, '已有文件应为修改而非新建');
    const written = await readFile(path.join(project, '.vscode', 'mcp.json'), 'utf8');
    assert.ok(written.includes('保留这条注释'), '原有注释应保留');
    // mcp.json 允许注释，先去注释再解析。
    const parsed = JSON.parse(written.replace(/^\s*\/\/.*$/gm, ''));
    assert.deepEqual(parsed.servers.existing, { type: 'stdio', command: 'keep' }, '原有服务不应被改动');
    assert.deepEqual(parsed.servers.gitnexus, { type: 'stdio', command: 'npx', args: ['gitnexus@1.6.12', 'mcp'] });

    const after = await probeResources(project, [], ['gitnexus']);
    assert.equal(after.mcps[0].missing, false, '写入后探测应命中');
    assert.ok(after.mcps[0].found.some(hit => hit.host === 'project'));

    // 已配置时不重复写入。
    const again = await previewMcpConfig(project, 'gitnexus', 'copilot', 'project');
    assert.equal(again.alreadyConfigured, true);
    assert.equal(again.content, null);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('JSONC 服务对象内注释含花括号时正确插入且原注释与配置保留', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const { root, project, hostFile } = await sandbox();
  try {
    await writeFile(hostFile, JSON.stringify({ servers: {} }));
    await mkdir(path.join(project, '.vscode'), { recursive: true });
    const target = path.join(project, '.vscode', 'mcp.json');
    const input = '{\n  "servers": {\n    // 注释里的 } 和 { 不影响对象配平\n    "existing": { "command": "keep" } // 末尾注释 }\n  }\n}\n';
    await writeFile(target, input);
    const preview = await previewMcpConfig(project, 'gitnexus', 'copilot', 'project');
    assert.ok(preview.content.includes('// 注释里的 } 和 { 不影响对象配平'));
    assert.ok(preview.content.includes('// 末尾注释 }'));
    const candidate = parseJsonc(preview.content);
    assert.ok(candidate, '预览必须仍然是可解析的 JSONC');
    assert.equal(candidate.servers.existing.command, 'keep');
    assert.deepEqual(candidate.servers.gitnexus.args, ['gitnexus@1.6.12', 'mcp']);
    await applyMcpConfig(project, preview);
    assert.deepEqual(parseJsonc(await readFile(target, 'utf8')), candidate);
    const empty = '{\n  "servers": {\n    /* 保留空对象注释 } { */\n  }\n}\n';
    await writeFile(target, empty);
    const emptyPreview = await previewMcpConfig(project, 'gitnexus', 'copilot', 'project');
    assert.ok(emptyPreview.content.includes('/* 保留空对象注释 } { */'));
    assert.deepEqual(parseJsonc(emptyPreview.content).servers.gitnexus.args, ['gitnexus@1.6.12', 'mcp']);
    const nested = '{"other":{"servers":{"wrong":{"command":"nested"}}},"servers":{"existing":{"command":"keep"}}}';
    await writeFile(target, nested);
    const nestedPreview = await previewMcpConfig(project, 'gitnexus', 'copilot', 'project');
    const nestedOutput = parseJsonc(nestedPreview.content);
    assert.equal(nestedOutput.other.servers.wrong.command, 'nested');
    assert.equal(nestedOutput.other.servers.gitnexus, undefined);
    assert.equal(nestedOutput.servers.existing.command, 'keep');
    assert.deepEqual(nestedOutput.servers.gitnexus.args, ['gitnexus@1.6.12', 'mcp']);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('写入用户级 Codex TOML 追加段，原有内容与其他服务不受影响', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const { root, project, hostFile } = await sandbox();
  try {
    await writeFile(hostFile, JSON.stringify({ servers: {} }));
    const target = await mcpConfigTarget(project, 'codex', 'shared');
    assert.ok(target.file.startsWith(root), '目标必须落在临时 HOME 内');
    await mkdir(path.dirname(target.file), { recursive: true });
    const original = 'model = "x"\n\n[mcp_servers.existing]\ncommand = "keep"\n';
    await writeFile(target.file, original);

    const preview = await previewMcpConfig(project, 'gitnexus', 'codex', 'shared');
    assert.equal(preview.target.format, 'toml');
    assert.ok(preview.content.includes('[mcp_servers.gitnexus]'));
    assert.ok(preview.content.startsWith(original), '原有内容应完整保留在前');
    assert.ok(preview.warnings.some(text => text.includes('工作区之外')));

    await applyMcpConfig(project, preview);
    const written = await readFile(target.file, 'utf8');
    // TOML 不能用 YAML 解析器读；这里按段与键逐项核对文本结构。
    assert.ok(written.startsWith(original), '原有内容应逐字保留');
    assert.match(written, /\[mcp_servers\.existing\]\s*\ncommand = "keep"/, '原有服务段不应被改动');
    const appended = written.slice(original.length);
    assert.match(appended, /^\s*\[mcp_servers\.gitnexus\]\s*$/m);
    assert.match(appended, /^type = "stdio"$/m);
    assert.match(appended, /^command = "npx"$/m);
    assert.match(appended, /^args = \["gitnexus@1\.6\.12", "mcp"\]$/m);
    // 新段必须在文件末尾独立成段，不能落进已有段内部。
    assert.ok(written.indexOf('[mcp_servers.gitnexus]') > written.indexOf('[mcp_servers.existing]'));
    // 探测应认出新增服务（TOML 行级匹配）。
    const probe = await probeResources(project, [], ['gitnexus', 'existing']);
    assert.equal(probe.mcps.find(item => item.name === 'gitnexus').missing, false);
    assert.equal(probe.mcps.find(item => item.name === 'existing').missing, false);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('其他宿主存在同名 MCP 时仍允许为所选目标配置，同一目标不会重复写入', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const { root, project, hostFile } = await sandbox();
  try {
    await writeFile(hostFile, JSON.stringify({ servers: { gitnexus: { command: 'existing' } } }));
    const preview = await previewMcpConfig(project, 'gitnexus', 'copilot', 'project');
    assert.equal(preview.alreadyConfigured, false);
    assert.ok(preview.content);
    await applyMcpConfig(project, preview);
    const again = await previewMcpConfig(project, 'gitnexus', 'copilot', 'project');
    assert.equal(again.alreadyConfigured, true);
    assert.equal(again.content, null);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('TOML 识别注释和引号键，不能安全判断时拒绝修改', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const { root, project, hostFile } = await sandbox();
  try {
    await writeFile(hostFile, JSON.stringify({ servers: {} }));
    const target = await mcpConfigTarget(project, 'codex', 'shared');
    await mkdir(path.dirname(target.file), { recursive: true });
    for (const input of [
      '[mcp_servers.gitnexus] # 已有配置\ncommand = "keep"\n',
      '["mcp_servers"."gitnexus"] # 已有配置\ncommand = "keep"\n',
      '[mcp_servers."git\\u006eexus"]\ncommand = "keep"\n',
      '[mcp_servers]\ngitnexus = { command = "keep" }\n',
    ]) {
      await writeFile(target.file, input);
      const probe = await probeResources(project, [], ['gitnexus']);
      assert.equal(probe.mcps[0].missing, false, input);
      const preview = await previewMcpConfig(project, 'gitnexus', 'codex', 'shared');
      assert.equal(preview.alreadyConfigured, true, input);
      assert.equal(preview.content, null);
      assert.equal(await readFile(target.file, 'utf8'), input);
    }
    for (const input of [
      'mcp_servers = { existing = { command = "keep" } }\n',
      'instructions = """\n[mcp_servers.gitnexus]\n"""\n',
    ]) {
      await writeFile(target.file, input);
      await assert.rejects(() => previewMcpConfig(project, 'gitnexus', 'codex', 'shared'), /无法安全|不支持/);
      assert.equal(await readFile(target.file, 'utf8'), input);
    }
    const multiline = 'instructions = """\n[mcp_servers.fake]\n"""\nvalues = [\n "a",\n "b",\n]\n[mcp_servers.gitnexus] # 已有\ncommand = "keep"\n';
    await writeFile(target.file, multiline);
    const probe = await probeResources(project, [], ['gitnexus', 'fake']);
    assert.equal(probe.mcps[0].missing, false, '多行内容不应遮蔽可识别的服务表');
    assert.equal(probe.mcps[1].missing, true, '多行字符串中的假表不能被当成配置');
    await assert.rejects(() => previewMcpConfig(project, 'gitnexus', 'codex', 'shared'), /无法安全|不支持/);
    const uncertain = 'mcp_servers = { other = { command = "keep" } }\n';
    await writeFile(target.file, uncertain);
    await assert.rejects(() => probeResources(project, [], ['gitnexus']), /无法确认|无法安全/);
    assert.equal(await readFile(target.file, 'utf8'), uncertain);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('需要凭据或来源不明的服务只给人工指引，不写配置', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const { root, project, hostFile } = await sandbox();
  try {
    await writeFile(hostFile, JSON.stringify({ servers: {} }));
    for (const [name, pattern] of [['yunxiao', /凭据/], ['never-listed', /未收录/]]) {
      const preview = await previewMcpConfig(project, name, 'copilot', 'project');
      assert.equal(preview.content, null, `${name} 不应生成可写内容`);
      assert.match(preview.manual ?? '', pattern);
      await assert.rejects(() => applyMcpConfig(project, preview), /凭据|无法|不支持|未收录/);
    }
    const builtin = await previewMcpConfig(project, 'lm-swagger', 'copilot', 'project');
    assert.ok(builtin.content, '内置 lm-swagger 应生成可写内容');
    assert.equal(await readFile(path.join(project, '.vscode', 'mcp.json'), 'utf8').catch(() => null), null, '被拒绝的预览不应创建文件');
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('预览之后文件被改动则拒绝写入，避免覆盖他人修改', async () => {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const { root, project, hostFile } = await sandbox();
  try {
    await writeFile(hostFile, JSON.stringify({ servers: {} }));
    const preview = await previewMcpConfig(project, 'gitnexus', 'cursor', 'project');
    await mkdir(path.join(project, '.cursor'), { recursive: true });
    await writeFile(path.join(project, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { other: {} } }));
    await assert.rejects(() => applyMcpConfig(project, preview), /已变化/);
    const kept = JSON.parse(await readFile(path.join(project, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepEqual(kept, { mcpServers: { other: {} } }, '他人写入的内容应原样保留');
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});
