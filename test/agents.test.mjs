import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadAgents, agentDefinition, expandProbeGlob } from '../dist/resources/agents/index.js';
import { vscodeProfiles } from '../dist/resources/agents/index.js';
import { mcpConfigCandidates } from '../dist/mcp/config/probe.js';
import { probeResources } from '../dist/resources/probe.js';
import { mcpConfigTarget } from '../dist/mcp/config/index.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LM_SPEC_AGENTS', 'LM_SPEC_MCP_CONFIG', 'LM_SPEC_SHARED_SKILLS'];

/** 隔离宿主目录：三个变量都要设，否则探测会读到真实机器上的配置。 */
async function sandbox() {
  const previous = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-agents-'));
  const project = path.join(root, 'project');
  await mkdir(path.join(project, '.spec'), { recursive: true });
  const home = path.join(root, 'home');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.APPDATA = path.join(home, 'AppData', 'Roaming');
  process.env.LM_SPEC_SHARED_SKILLS = path.join(root, 'skills');
  delete process.env.LM_SPEC_AGENTS;
  delete process.env.LM_SPEC_MCP_CONFIG;
  return { root, project, home, previous };
}

function restore(previous) {
  for (const [key, value] of Object.entries(previous)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

test('内置宿主清单登记四个宿主，且只写锚点路径不写本机绝对路径', async () => {
  const { root, project, previous } = await sandbox();
  try {
    const registry = await loadAgents(project);
    assert.deepEqual(Object.keys(registry.agents).sort(), ['codex', 'copilot', 'cursor', 'dsh']);
    assert.equal(agentDefinition(registry, 'copilot').container, 'servers');
    assert.equal(agentDefinition(registry, 'cursor').container, 'mcpServers');
    assert.equal(agentDefinition(registry, 'codex').tomlSection, 'mcp_servers');
    assert.equal(agentDefinition(registry, 'dsh').defaultProfile, 'headless');
    assert.equal(registry.projectFallbacks[0].path, '{root}/.mcp.json');
    const copilot = agentDefinition(registry, 'copilot').capabilities;
    const codex = agentDefinition(registry, 'codex').capabilities;
    const dsh = agentDefinition(registry, 'dsh').capabilities;
    const cursor = agentDefinition(registry, 'cursor').capabilities;
    assert.equal(copilot.lmSpec.adapterRegistered, true);
    assert.equal(copilot.lmSpec.operations.resume, false);
    assert.equal(copilot.lmSpec.session.sessionId, 'unavailable');
    assert.equal(copilot.lmSpec.subagent.nativeHandoff, false);
    assert.deepEqual(copilot.lmSpec.subagent.methods, ['code chat --new-window']);
    assert.equal(copilot.lmSpec.interaction.nativeBridge, false);
    assert.equal(copilot.host.hooks.status, 'conditional');
    assert.deepEqual(copilot.host.hooks.events, ['agentStop']);
    assert.equal(copilot.lmSpec.hooks.integrated, true);
    assert.deepEqual(copilot.lmSpec.hooks.handledEvents, ['agentStop']);
    assert.equal(copilot.lmSpec.codeEvidence, undefined, '实现证据不应和 lm-spec 能力混在一起');
    assert.ok(agentDefinition(registry, 'copilot').implementationEvidence);
    assert.equal(codex.lmSpec.operations.resume, true);
    assert.equal(codex.lmSpec.operations.queryStatus, false);
    assert.equal(codex.host.subagent.native.status, 'conditional');
    assert.equal(codex.lmSpec.subagent.nativeHandoff, true);
    assert.equal(codex.lmSpec.subagent.startsIndependentExecution, false);
    assert.equal(dsh.lmSpec.operations.queryStatus, true);
    assert.equal(dsh.lmSpec.subagent.nativeHandoff, true);
    assert.equal(cursor.lmSpec.adapterRegistered, false);
    const packageRoot = path.resolve(path.dirname(registry.file), '..');
    for (const agent of Object.values(registry.agents)) {
      assert.ok(agent.capabilities.host.hooks, `${agent.id} 必须声明宿主 hooks 能力`);
      assert.equal(typeof agent.capabilities.lmSpec.hooks.integrated, 'boolean', `${agent.id} 必须声明 lm-spec hooks 接入状态`);
      assert.ok(Array.isArray(agent.capabilities.lmSpec.hooks.handledEvents), `${agent.id} 必须列出 lm-spec 处理的 hooks 事件`);
      const evidence = agent.implementationEvidence;
      assert.ok(evidence, `${agent.id} 必须有实现证据清单`);
      for (const files of Object.values(evidence)) {
        for (const file of files) await readFile(path.join(packageRoot, file), 'utf8');
      }
    }
    // 清单要在别人机器上直接可用，出现本机路径就会指向无效位置。
    const raw = await readFile(registry.file, 'utf8');
    for (const fragment of ['D:/', 'D:\\', 'C:/', 'C:\\', '/Users/', '12032']) {
      assert.ok(!raw.includes(fragment), `宿主清单不应包含本机路径片段 ${fragment}`);
    }
    await assert.rejects(async () => agentDefinition(registry, 'nope'), /--agent/);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('项目 .spec/agents.yaml 覆盖内置清单，自定义宿主可写入也可探测', async () => {
  const { root, project, home, previous } = await sandbox();
  try {
    await writeFile(path.join(project, '.spec', 'agents.yaml'), [
      'version: 1',
      'agents:',
      '  custom:',
      '    display: 自定义宿主',
      '    format: json',
      '    container: mcpServers',
      '    project: "{root}/.custom/mcp.json"',
      '    shared: "{home}/.custom/mcp.json"',
      '',
    ].join('\n'));
    const registry = await loadAgents(project);
    assert.equal(registry.file, path.join(project, '.spec', 'agents.yaml'));
    assert.deepEqual(Object.keys(registry.agents), ['custom']);
    // 写入目标与探测位置都跟着清单走，代码里没有该宿主的任何分支。
    const target = await mcpConfigTarget(project, 'custom', 'project');
    assert.equal(target.file, path.join(project, '.custom', 'mcp.json'));
    assert.equal(target.container, 'mcpServers');
    await mkdir(path.dirname(target.file), { recursive: true });
    await writeFile(target.file, JSON.stringify({ mcpServers: { 'my-server': { type: 'stdio', command: 'x' } } }));
    const candidates = await mcpConfigCandidates(project);
    assert.ok(candidates.some(item => item.file === target.file), '探测位置应包含自定义宿主的项目级配置');
    const probe = await probeResources(project, [], ['my-server']);
    assert.equal(probe.mcps[0].missing, false);
    assert.ok(probe.mcps[0].found.some(hit => hit.file === target.file));
    // 覆盖后内置宿主不再可用，避免用户以为两份清单会合并。
    await assert.rejects(() => mcpConfigTarget(project, 'copilot', 'project'), /--agent/);
    // LM_SPEC_AGENTS 优先级最高。
    const other = path.join(root, 'other-agents.yaml');
    await writeFile(other, 'version: 1\nagents:\n  elsewhere:\n    format: toml\n    tomlSection: mcp_servers\n    shared: "{home}/.elsewhere/config.toml"\n');
    process.env.LM_SPEC_AGENTS = other;
    assert.deepEqual(Object.keys((await loadAgents(project)).agents), ['elsewhere']);
    assert.equal((await mcpConfigTarget(project, 'elsewhere', 'shared')).file, path.join(home, '.elsewhere', 'config.toml'));
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('MCP 探测保留 assets/agents.yaml 的支持宿主集合，不被项目清单覆盖缩小', async () => {
  const { root, project, home, previous } = await sandbox();
  try {
    await writeFile(path.join(project, '.spec', 'agents.yaml'), [
      'version: 1',
      'agents:',
      '  custom:',
      '    display: 自定义宿主',
      '    format: json',
      '    container: mcpServers',
      '    project: "{root}/.custom/mcp.json"',
      '    shared: "{home}/.custom/mcp.json"',
      '',
    ].join('\n'));
    const codexConfig = path.join(home, '.codex', 'config.toml');
    await mkdir(path.dirname(codexConfig), { recursive: true });
    await writeFile(codexConfig, '[mcp_servers.from-codex]\ncommand = "node"\nargs = ["server.js"]\n');
    const dshConfig = path.join(home, '.dsh', 'profiles', 'headless', 'cordis.patch.yml');
    await mkdir(path.dirname(dshConfig), { recursive: true });
    await writeFile(dshConfig, '- insert:\n    - id: mcp-dsh\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: from-dsh\n        transport: stdio\n        command: node\n');

    const candidates = await mcpConfigCandidates(project);
    for (const host of ['copilot', 'codex', 'cursor', 'dsh']) {
      assert.ok(candidates.some(item => item.host === host), `探测候选应包含 assets/agents.yaml 支持的 ${host}`);
    }
    const probe = await probeResources(project, [], ['from-codex', 'from-dsh']);
    assert.equal(probe.mcps.find(item => item.name === 'from-codex')?.missing, false);
    assert.equal(probe.mcps.find(item => item.name === 'from-dsh')?.missing, false);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('probeGlob 的一层通配展开为全部 profile 的 patch 文件', async () => {
  const { root, project, home, previous } = await sandbox();
  try {
    for (const profile of ['headless', 'web']) {
      const file = path.join(home, '.dsh', 'profiles', profile, 'cordis.patch.yml');
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, `- insert:\n    - id: mcp-x\n      name: "@deepseek-ai/dsh-mcp-client"\n      config:\n        serverName: server-${profile}\n        transport: stdio\n        command: npx\n`);
    }
    const registry = await loadAgents(project);
    const found = await expandProbeGlob(agentDefinition(registry, 'dsh').probeGlob, project);
    assert.deepEqual(found.map(item => path.basename(path.dirname(item.file))).sort(), ['headless', 'web']);
    const probe = await probeResources(project, [], ['server-web']);
    assert.equal(probe.mcps[0].missing, false, '非默认 profile 的服务也应探测到');
    // 目录不存在时返回空，不抛错。
    assert.deepEqual(await expandProbeGlob('{home}/.missing/*/x.yml', project), []);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('VS Code profile 显示用户名称，缺失名称时回退目录 ID', async () => {
  const { root, project, home, previous } = await sandbox();
  try {
    const userRoot = path.join(home, 'AppData', 'Roaming', 'Code', 'User');
    const named = path.join(userRoot, 'profiles', '-464ae2bb');
    const unnamed = path.join(userRoot, 'profiles', 'other');
    await mkdir(named, { recursive: true });
    await mkdir(unnamed, { recursive: true });
    await writeFile(path.join(named, 'mcp.json'), '{}');
    await writeFile(path.join(unnamed, 'mcp.json'), '{}');
    await mkdir(path.join(userRoot, 'globalStorage'), { recursive: true });
    await writeFile(path.join(userRoot, 'globalStorage', 'storage.json'), JSON.stringify({
      userDataProfiles: [{ location: '-464ae2bb', name: '前端开发' }],
    }));
    const profiles = await vscodeProfiles(project);
    assert.ok(profiles.some(item => item.id === '-464ae2bb' && item.display.startsWith('前端开发：')));
    assert.ok(profiles.some(item => item.id === 'other' && item.display.startsWith('other：')));
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('清单校验拒绝写死路径、未知锚点与缺字段的宿主定义', async () => {
  const { root, project, previous } = await sandbox();
  const file = path.join(project, '.spec', 'agents.yaml');
  const entry = body => `version: 1\nagents:\n  x:\n${body}`;
  try {
    await writeFile(file, 'version: 2\nagents: {}\n');
    await assert.rejects(() => loadAgents(project), /version 必须是 1/);
    await writeFile(file, entry('    format: json\n    container: servers\n    project: "C:/fixed/mcp.json"\n'));
    await assert.rejects(() => loadAgents(project), /锚点/);
    await writeFile(file, entry('    format: json\n    container: servers\n    project: "{bogus}/mcp.json"\n'));
    await assert.rejects(() => loadAgents(project), /未知占位符/);
    await writeFile(file, entry('    format: json\n    container: servers\n    project: "{root}/../mcp.json"\n'));
    await assert.rejects(() => loadAgents(project), /不能使用 \.\./);
    await writeFile(file, entry('    format: json\n    project: "{root}/mcp.json"\n'));
    await assert.rejects(() => loadAgents(project), /必须声明 container/);
    await writeFile(file, entry('    format: toml\n    shared: "{home}/config.toml"\n'));
    await assert.rejects(() => loadAgents(project), /必须声明 tomlSection/);
    await writeFile(file, entry('    format: dsh-patch\n    shared: "{home}/patch.yml"\n'));
    await assert.rejects(() => loadAgents(project), /必须声明 plugin/);
    await writeFile(file, entry('    format: yaml\n    shared: "{home}/x.yml"\n'));
    await assert.rejects(() => loadAgents(project), /format 只能是/);
    await writeFile(file, entry('    format: json\n    container: servers\n    note: 只有说明没有位置\n'));
    await assert.rejects(() => loadAgents(project), /至少要声明 project 或 shared/);
    // 按 profile 分目录却没给扫描模板：探测会把 {profile} 展开成空串，静默查错位置。
    await writeFile(file, entry('    format: dsh-patch\n    plugin: "@scope/mcp"\n    shared: "{home}/.x/profiles/{profile}/patch.yml"\n'));
    await assert.rejects(() => loadAgents(project), /必须声明 probeGlob/);
    await writeFile(file, 'version: 1\nagents: {}\nprojectFallbacks:\n  - path: "{root}/.mcp.json"\n    format: json\n');
    await assert.rejects(() => loadAgents(project), /必须声明 container/);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});

test('清单校验 host hooks、lmSpec hooks 与实现证据结构', async () => {
  const { root, project, previous } = await sandbox();
  const file = path.join(project, '.spec', 'agents.yaml');
  const entry = capabilities => [
    'version: 1', 'agents:', '  x:', '    format: json', '    container: mcpServers', '    project: "{root}/.x/mcp.json"',
    '    capabilities:', ...capabilities.split('\n').map(line => `      ${line}`), '',
  ].join('\n');
  try {
    await writeFile(file, entry('host:\n  hooks:\n    status: unknown'), 'utf8');
    await assert.rejects(() => loadAgents(project), /hooks.status/);

    await writeFile(file, entry('lmSpec:\n  hooks:\n    integrated: "yes"'), 'utf8');
    await assert.rejects(() => loadAgents(project), /hooks.integrated/);

    await writeFile(file, [
      'version: 1', 'agents:', '  x:', '    format: json', '    container: mcpServers', '    project: "{root}/.x/mcp.json"',
      '    implementationEvidence:', '      hooks: src/adapters/copilot/hooks/stop.ts', '',
    ].join('\n'), 'utf8');
    await assert.rejects(() => loadAgents(project), /implementationEvidence.hooks/);

    await writeFile(file, [
      'version: 1', 'agents:', '  x:', '    format: json', '    container: mcpServers', '    project: "{root}/.x/mcp.json"',
      '    capabilities:', '      host:', '        hooks:', '          status: conditional', '          events: [agentStop]', '          limitations: [仅结束事件触发]',
      '      lmSpec:', '        hooks:', '          integrated: true', '          handledEvents: [agentStop]',
      '    implementationEvidence:', '      hooks: [src/adapters/copilot/hooks/stop.ts]', '',
    ].join('\n'), 'utf8');
    const agent = agentDefinition(await loadAgents(project), 'x');
    assert.deepEqual(agent.capabilities.host.hooks.events, ['agentStop']);
    assert.equal(agent.capabilities.lmSpec.hooks.integrated, true);
    assert.deepEqual(agent.implementationEvidence.hooks, ['src/adapters/copilot/hooks/stop.ts']);
  } finally {
    restore(previous);
    await cleanupWorkspace(root);
  }
});
