import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { loadCatalog, catalogSkill, mcpGuidance, skillGuidance } from '../dist/resources/catalog/index.js';
import { readFile } from 'node:fs/promises';
import { previewSkillInstall } from '../dist/resources/skills/install.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('内置清单覆盖内置流程声明的全部技能，并记录嵌套技能的精确路径', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cat-'));
  try {
    const catalog = await loadCatalog(root);
    // 内置 front-end 声明的 9 个技能必须都能查到来源，否则 init 给不出获取指引。
    for (const name of ['brainstorming', 'api-contract', 'writing-doc', 'gitnexus', 'test-driven-development',
      'verification-before-completion', 'browser-verification', 'visual-workflow', 'requesting-code-review']) {
      assert.ok(catalogSkill(catalog, name), `清单缺少内置流程声明的技能 ${name}`);
    }
    // apifox-cli 是活跃的嵌套技能，靠 path 定位。
    assert.equal(catalogSkill(catalog, 'apifox-cli').skill.path, 'api-contract/apifox-cli');
    // writing-plans、find-skills 等已随 superpowers/skill-routing 归档，不在此清单中。
    assert.equal(catalogSkill(catalog, 'writing-plans'), null);
    assert.equal(catalogSkill(catalog, 'find-skills'), null);
    // ego-browser 随应用分发，没有远程仓库，不进 skills 而是 bundledSkills。
    assert.equal(catalogSkill(catalog, 'ego-browser'), null);
    assert.equal(catalog.bundledSkills['ego-browser'].providedBy, 'ego lite');
    assert.equal(catalogSkill(catalog, 'no-such-skill'), null);
    // 清单只收录 lm-skill 一个远程来源。
    assert.deepEqual(Object.keys(catalog.sources), ['lm-skill']);
    for (const skill of Object.values(catalog.skills)) assert.equal(skill.source, 'lm-skill');
  } finally {
    await cleanupWorkspace(root);
  }
});

test('清单只含远程地址，不写任何本机路径', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cat-portable-'));
  try {
    const catalog = await loadCatalog(root);
    const raw = await readFile(catalog.file, 'utf8');
    // 别人机器上不存在这些目录，清单里出现就会指向无效位置。
    for (const fragment of ['D:/', 'D:\\', 'C:/', 'C:\\', '/Users/', 'localHint', '孚嘉', '12032']) {
      assert.ok(!raw.includes(fragment), `清单不应包含本机路径片段 ${fragment}`);
    }
    // 每个 git 来源都要有可访问的远程地址。
    for (const source of Object.values(catalog.sources)) {
      assert.equal(source.kind, 'git');
      assert.match(source.url, /^https?:\/\//, `${source.id} 必须是远程地址`);
      if (source.sshUrl) assert.match(source.sshUrl, /^git@/, `${source.id} 的备用地址应是 SSH`);
    }
    // 主技能库两种协议都记录，HTTPS 不通时可回退 SSH。
    assert.ok(catalog.sources['lm-skill'].sshUrl, '主技能库应记录备用 SSH 地址');
    // 技能来源说明给出的是远程地址，而不是本机目录。
    assert.match(skillGuidance(catalog, 'apifox-cli'), /https:\/\/github\.com\/TomorrowLM\/lm-skill/);
    assert.match(skillGuidance(catalog, 'apifox-cli'), /api-contract\/apifox-cli/);
    assert.match(skillGuidance(catalog, 'ego-browser'), /随 ego lite 分发/);
    assert.match(skillGuidance(catalog, 'ego-browser'), /没有远程仓库/);
    assert.match(skillGuidance(catalog, 'unknown-skill'), /未收录/);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('MCP 指引按来源性质区分，不承诺代为安装也不泄露凭据', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cat-mcp-'));
  try {
    const catalog = await loadCatalog(root);
    // 可代写的服务直接给出命令与选择项。
    assert.match(mcpGuidance(catalog, 'gitnexus'), /lm-spec mcp config gitnexus/);
    assert.match(mcpGuidance(catalog, 'gitnexus'), /--agent/);
    assert.match(mcpGuidance(catalog, 'gitnexus'), /--scope project\|shared/);
    // local 模式（默认）保持之前口径：需要凭据的远程服务只给人工指引，并提示可改用网关。
    assert.match(mcpGuidance(catalog, 'yunxiao'), /凭据/);
    assert.match(mcpGuidance(catalog, 'yunxiao'), /gateway/);
    // gateway 模式下可代理的服务指向网关与 credentials login。
    assert.match(mcpGuidance(catalog, 'yunxiao', 'gateway'), /聚合网关/);
    assert.match(mcpGuidance(catalog, 'yunxiao', 'gateway'), /credentials login yunxiao/);
    assert.match(mcpGuidance(catalog, 'figma', 'gateway'), /credentials login figma/);
    assert.match(mcpGuidance(catalog, 'never-heard-of'), /未收录/);
    // installable 表示能否代为写入宿主配置：来源明确且不需凭据才为 true。
    assert.equal(catalog.mcps.gitnexus.installable, true, 'npm 来源明确，可写入配置');
    for (const name of ['yunxiao', 'figma']) {
      assert.equal(catalog.mcps[name].installable, false, `${name} 需要凭据，local 模式不代写`);
      assert.equal(catalog.mcps[name].proxy !== undefined, true, `${name} 应可经网关代理`);
      assert.ok(catalog.mcps[name].credentials?.keys.length, `${name} 应登记凭据键名`);
    }
    assert.equal(catalog.mcps['lm-swagger'].installable, true, '内置 lm-swagger 可写入配置');
    assert.equal(catalog.mcps['lm-swagger'].proxy, 'builtin', '内置服务进程内挂载');
    // 默认清单只收录流程可能声明的服务；宿主自管的服务由项目按需补进自己的清单。
    for (const name of ['magpie', 'node_repl']) {
      assert.equal(catalog.mcps[name], undefined, `${name} 由宿主自身管理，不应进默认清单`);
    }
    // 需要凭据的一律不可代写；同时必须可经网关代理并登记凭据键名，清单不保存任何值。
    for (const entry of Object.values(catalog.mcps)) {
      if (entry.requiresAuth) {
        assert.equal(entry.installable, false, `${entry.name} 需要凭据，不应代为写入`);
        assert.ok(entry.proxy, `${entry.name} 需要凭据，必须经网关代理`);
        assert.ok(entry.credentials?.keys.length, `${entry.name} 应登记凭据键名`);
      }
    }
    // 清单不得写入本机时点地址或凭据。
    const raw = JSON.stringify(catalog.mcps);
    assert.ok(!raw.includes('127.0.0.1'), '本机网关地址随安装而变，不应固化进清单');
    assert.ok(!raw.includes('runtimes'), '宿主运行时路径随版本漂移，不应固化进清单');
  } finally {
    await cleanupWorkspace(root);
  }
});

test('项目清单可登记宿主自管的 MCP，仍只给人工指引不写配置', async () => {
  const previous = { LM_SPEC_CATALOG: process.env.LM_SPEC_CATALOG };
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cat-hostmanaged-'));
  try {
    const project = path.join(root, 'project');
    await mkdir(path.join(project, '.spec'), { recursive: true });
    await writeFile(path.join(project, '.spec', 'catalog.yaml'), [
      'version: 1',
      'mcps:',
      '  gateway-x:',
      '    kind: local-gateway',
      '    installable: false',
      '    host: codex',
      '    note: 网关地址由该工具安装时写入，端口随安装而变。请在该工具中完成接入。',
      '  runtime-y:',
      '    kind: bundled',
      '    installable: false',
      '    host: codex',
      '    note: 宿主随应用分发的内置运行时，路径由应用管理。',
      '',
    ].join('\n'));
    const catalog = await loadCatalog(project);
    // 这两类服务永远不可代写，指引必须说明由谁准备，而不是让 CLI 去猜地址。
    assert.match(mcpGuidance(catalog, 'gateway-x'), /无法由 lm-spec 代为准备/);
    assert.match(mcpGuidance(catalog, 'gateway-x'), /完成接入/);
    assert.match(mcpGuidance(catalog, 'runtime-y'), /内置运行时/);
    for (const name of ['gateway-x', 'runtime-y']) assert.equal(catalog.mcps[name].installable, false);
  } finally {
    if (previous.LM_SPEC_CATALOG === undefined) delete process.env.LM_SPEC_CATALOG;
    else process.env.LM_SPEC_CATALOG = previous.LM_SPEC_CATALOG;
    await cleanupWorkspace(root);
  }
});

test('清单按 path 取深层技能，项目清单可覆盖包内默认', async () => {
  const previous = { LM_SPEC_CATALOG: process.env.LM_SPEC_CATALOG, LM_SPEC_SKILL_SOURCE_DIR: process.env.LM_SPEC_SKILL_SOURCE_DIR };
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cat-inst-'));
  try {
    const project = path.join(root, 'project');
    const library = path.join(root, 'library');
    // 三层嵌套：仅靠「顶层 + 一层子目录」的查找会失败。
    const deep = path.join(library, 'group', 'skills', 'deep-skill');
    await mkdir(deep, { recursive: true });
    await writeFile(path.join(deep, 'SKILL.md'), '# deep\n');
    await mkdir(path.join(project, '.spec'), { recursive: true });
    // 清单只登记远程来源；本机副本由环境变量提供，不写进清单。
    await writeFile(path.join(project, '.spec', 'catalog.yaml'), [
      'version: 1',
      'sources:',
      '  remote-lib:',
      '    kind: git',
      '    url: https://example.com/skills.git',
      '    display: 测试技能库',
      'skills:',
      '  deep-skill: { source: remote-lib, path: group/skills/deep-skill }',
      '',
    ].join('\n'));
    process.env.LM_SPEC_SKILL_SOURCE_DIR = library;

    const catalog = await loadCatalog(project);
    assert.equal(catalog.file, path.join(project, '.spec', 'catalog.yaml'), '项目清单应覆盖包内默认');
    const preview = await previewSkillInstall(project, 'deep-skill', 'project');
    assert.equal(preview.catalog.path, 'group/skills/deep-skill');
    assert.deepEqual(preview.files.map(file => file.path), ['SKILL.md']);
    assert.equal(preview.source.kind, 'local', '有本地副本时不应联网');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await cleanupWorkspace(root);
  }
});

test('清单校验拒绝越界路径、未定义来源与非法 kind', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cat-bad-'));
  try {
    const project = path.join(root, 'project');
    await mkdir(path.join(project, '.spec'), { recursive: true });
    const file = path.join(project, '.spec', 'catalog.yaml');
    const base = 'version: 1\nsources:\n  s:\n    kind: git\n    url: https://example.com/s.git\n';
    await writeFile(file, `${base}skills:\n  a: { source: s, path: ../escape }\n`);
    await assert.rejects(() => loadCatalog(project), /不能使用 \.\./);
    await writeFile(file, `${base}skills:\n  a: { source: missing, path: a }\n`);
    await assert.rejects(() => loadCatalog(project), /未定义的来源/);
    await writeFile(file, `${base}mcps:\n  m: { kind: bogus }\n`);
    await assert.rejects(() => loadCatalog(project), /kind 无效/);
    await writeFile(file, 'version: 2\nsources: {}\n');
    await assert.rejects(() => loadCatalog(project), /version 必须是 1/);
    await writeFile(file, 'version: 1\nsources:\n  s:\n    kind: git\n');
    await assert.rejects(() => loadCatalog(project), /必须是非空字符串/);
    // 没有远程仓库的技能不能塞进 sources，必须走 bundledSkills。
    await writeFile(file, 'version: 1\nsources:\n  s:\n    kind: local\n    localHint: /tmp/lib\n');
    await assert.rejects(() => loadCatalog(project), /只能是 git/);
    await writeFile(file, `${base}skills:\n  a: { source: s, path: a }\nbundledSkills:\n  a: { providedBy: x }\n`);
    await assert.rejects(() => loadCatalog(project), /只保留一处/);
  } finally {
    await cleanupWorkspace(root);
  }
});
