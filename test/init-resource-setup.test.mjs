import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { setupInitResources } from '../dist/cli/wizard/resource-setup.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { parse } from 'yaml';

const ENV = ['HOME', 'USERPROFILE', 'APPDATA', 'LM_SPEC_SHARED_SKILLS', 'LM_SPEC_SKILL_SOURCE_DIR', 'LM_SPEC_MCP_CONFIG', 'LM_SPEC_CATALOG', 'LM_SPEC_AGENTS'];

test('local 模式（默认）：向导按用户选择补齐项目技能与指定宿主 MCP，并保留已有内容', async () => {
  const prior = Object.fromEntries(ENV.map(key => [key, process.env[key]]));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-setup-'));
  const project = path.join(root, 'project');
  const source = path.join(root, 'source');
  const messages = [];
  try {
    await mkdir(path.join(source, 'brainstorming'), { recursive: true });
    await mkdir(path.join(project, '.vscode'), { recursive: true });
    await writeFile(path.join(source, 'brainstorming', 'SKILL.md'), '# brainstorming\n');
    await writeFile(path.join(project, '.vscode', 'mcp.json'), '{"servers":{"existing":{"command":"keep"}}}\n');
    Object.assign(process.env, { HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'),
      LM_SPEC_SHARED_SKILLS: path.join(root, 'shared'), LM_SPEC_SKILL_SOURCE_DIR: source });
    delete process.env.LM_SPEC_MCP_CONFIG;
    delete process.env.LM_SPEC_CATALOG;
    delete process.env.LM_SPEC_AGENTS;
    const choices = ['project', 'configure', 'copilot', 'project'];
    const ui = { choose: async () => choices.shift(), confirm: async () => true, input: async (_prompt, initial) => initial, log: message => messages.push(message) };
    await setupInitResources(project, { skills: ['brainstorming'], mcps: ['gitnexus'] }, ui);
    assert.equal(await readFile(path.join(project, '.agents', 'skills', 'brainstorming', 'SKILL.md'), 'utf8'), '# brainstorming\n');
    const config = JSON.parse(await readFile(path.join(project, '.vscode', 'mcp.json'), 'utf8'));
    assert.equal(config.servers.existing.command, 'keep');
    assert.deepEqual(config.servers.gitnexus.args, ['gitnexus@1.6.12', 'mcp']);
    assert.ok(messages.some(message => /配置|预览/.test(message)));
    assert.equal(choices.length, 0);
  } finally {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await cleanupWorkspace(root);
  }
});

test('local 模式：内置可写 MCP 可预览，用户跳过后不写配置', async () => {
  const prior = Object.fromEntries(ENV.map(key => [key, process.env[key]]));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-setup-manual-'));
  try {
    const project = path.join(root, 'project');
    await mkdir(project);
    Object.assign(process.env, { HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'shared') });
    delete process.env.LM_SPEC_MCP_CONFIG;
    delete process.env.LM_SPEC_CATALOG;
    delete process.env.LM_SPEC_AGENTS;
    const messages = [];
    const ui = { choose: async () => 'skip', confirm: async () => false, input: async () => '', log: message => messages.push(message) };
    await setupInitResources(project, { skills: ['brainstorming'], mcps: ['lm-swagger', 'yunxiao'] }, ui);
    assert.ok(messages.some(message => /未在项目或公共配置中找到/.test(message)));
    assert.ok(messages.some(message => /访问凭据/.test(message)));
    // lm-swagger 是内置可写配置：用户选择 skip 后不落盘。
    assert.ok(messages.some(message => /已跳过 MCP lm-swagger/.test(message)));
    await assert.rejects(readFile(path.join(project, '.vscode', 'mcp.json')), { code: 'ENOENT' });
    await assert.rejects(readFile(path.join(project, '.agents', 'skills', 'brainstorming', 'SKILL.md')), { code: 'ENOENT' });
  } finally {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await cleanupWorkspace(root);
  }
});

test('local 模式：另一个宿主已有配置时可为所选 DSH profile 配置服务', async () => {
  const prior = Object.fromEntries(ENV.map(key => [key, process.env[key]]));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-setup-profile-'));
  try {
    const project = path.join(root, 'project');
    const home = path.join(root, 'home');
    const appdata = path.join(root, 'appdata');
    await mkdir(project);
    await mkdir(path.join(appdata, 'Code', 'User'), { recursive: true });
    await writeFile(path.join(appdata, 'Code', 'User', 'mcp.json'), '{"servers":{"gitnexus":{"command":"old"}}}');
    Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: appdata, LM_SPEC_SHARED_SKILLS: path.join(root, 'shared') });
    delete process.env.LM_SPEC_MCP_CONFIG;
    delete process.env.LM_SPEC_CATALOG;
    delete process.env.LM_SPEC_AGENTS;
    const choices = ['configure', 'dsh', 'shared'];
    const ui = { choose: async () => choices.shift(), confirm: async () => true, input: async () => 'web', log: () => {} };
    await setupInitResources(project, { skills: [], mcps: ['gitnexus'] }, ui);
    const patch = parse(await readFile(path.join(home, '.dsh', 'profiles', 'web', 'cordis.patch.yml'), 'utf8'));
    assert.equal(patch[0].insert[0].config.serverName, 'gitnexus');
    assert.equal(patch[0].insert[0].name, '@deepseek-ai/dsh-mcp-client');
  } finally {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await cleanupWorkspace(root);
  }
});

test('local 模式：预先多选 Agent 工具时按各目标写入缺失 MCP，已有配置保留', async () => {
  const prior = Object.fromEntries(ENV.map(key => [key, process.env[key]]));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-setup-targets-'));
  try {
    const project = path.join(root, 'project');
    await mkdir(project);
    await mkdir(path.join(project, '.vscode'), { recursive: true });
    await writeFile(path.join(project, '.vscode', 'mcp.json'), '{"servers":{"gitnexus":{"command":"existing"}}}');
    Object.assign(process.env, { HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'shared') });
    delete process.env.LM_SPEC_MCP_CONFIG;
    delete process.env.LM_SPEC_CATALOG;
    delete process.env.LM_SPEC_AGENTS;
    const messages = [];
    const ui = { choose: async () => { throw new Error('多目标模式下不应再选择 Agent'); }, confirm: async () => true, input: async (_prompt, initial) => initial, log: message => messages.push(message) };
    await setupInitResources(project, {
      skills: [], mcps: ['gitnexus'],
      agentTargets: [{ agent: 'copilot', scope: 'project' }, { agent: 'cursor', scope: 'project' }],
    }, ui);
    const vscode = JSON.parse(await readFile(path.join(project, '.vscode', 'mcp.json'), 'utf8'));
    assert.equal(vscode.servers.gitnexus.command, 'existing');
    const cursor = JSON.parse(await readFile(path.join(project, '.cursor', 'mcp.json'), 'utf8'));
    assert.deepEqual(cursor.mcpServers.gitnexus.args, ['gitnexus@1.6.12', 'mcp']);
    assert.ok(messages.some(message => message.includes('已在')));
    assert.ok(messages.some(message => message.includes('已写入')));
  } finally {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await cleanupWorkspace(root);
  }
});

test('gateway 模式：宿主只写一条 lm-spec 网关服务，凭据缺失只提示', async () => {
  const prior = Object.fromEntries(ENV.map(key => [key, process.env[key]]));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-setup-gateway-'));
  try {
    const project = path.join(root, 'project');
    await mkdir(project);
    await mkdir(path.join(project, '.vscode'), { recursive: true });
    await writeFile(path.join(project, '.vscode', 'mcp.json'), '{"servers":{"existing":{"command":"keep"}}}\n');
    Object.assign(process.env, { HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: path.join(root, 'appdata'),
      LM_SPEC_SHARED_SKILLS: path.join(root, 'shared'), LM_SPEC_HOME: path.join(root, 'lm-home') });
    delete process.env.LM_SPEC_MCP_CONFIG;
    delete process.env.LM_SPEC_CATALOG;
    delete process.env.LM_SPEC_AGENTS;
    delete process.env.YUNXIAO_TOKEN;
    const messages = [];
    const ui = { choose: async () => { throw new Error('网关模式下不应逐个选择 Agent'); }, confirm: async () => true, input: async (_prompt, initial) => initial, log: message => messages.push(message) };
    await setupInitResources(project, {
      skills: [], mcps: ['gitnexus', 'yunxiao', 'lm-swagger'], mcpMode: 'gateway',
      agentTargets: [{ agent: 'copilot', scope: 'project' }],
    }, ui);
    const config = JSON.parse(await readFile(path.join(project, '.vscode', 'mcp.json'), 'utf8'));
    assert.equal(config.servers.existing.command, 'keep');
    assert.equal(config.servers.gitnexus, undefined, '网关模式不逐个写服务');
    assert.equal(config.servers.yunxiao, undefined);
    assert.deepEqual(config.servers['lm-spec'].args.slice(1), ['mcp', 'serve']);
    assert.ok(messages.some(message => /credentials login yunxiao/.test(message)), '缺凭据应提示 login');
    assert.ok(messages.some(message => /经 lm-spec 网关接入/.test(message)));
  } finally {
    for (const [key, value] of Object.entries(prior)) value === undefined ? delete process.env[key] : process.env[key] = value;
    await cleanupWorkspace(root);
  }
});
