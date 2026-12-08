import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { previewInit, applyInit } from '../dist/init/index.js';

test('预览确认后安装公共技能并幂等注入项目指令，不覆盖用户内容', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-builtin-'));
  const previous = process.env.LM_SPEC_SHARED_SKILLS;
  try {
    process.env.LM_SPEC_SHARED_SKILLS = path.join(root, 'shared');
    const project = path.join(root, 'project');
    await mkdir(project);
    const agents = path.join(project, 'AGENTS.md');
    await writeFile(agents, '# 原有规则\n请保留。\n');
    const selection = { flows: ['standard'], defaultFlow: 'standard', featuresMode: 'module', agentsMd: 'inject', templates: 'skip' };
    const preview = await previewInit(project, selection);
    await assert.rejects(readFile(path.join(root, 'shared', 'lm-spec', 'SKILL.md')), { code: 'ENOENT' });
    assert.match(preview.files.find(file => file.path === 'AGENTS.md').content, /lm-spec/);
    await applyInit(project, preview);
    const content = await readFile(agents, 'utf8');
    assert.match(content, /# 原有规则/);
    assert.match(content, /lm-spec:begin/);
    // 管理段必须在文件开头：长文档末尾的指引容易被模型忽略；用户原有内容保留在其后。
    assert.ok(content.startsWith('<!-- lm-spec:begin'), '管理段应位于 AGENTS.md 开头');
    assert.ok(content.indexOf('lm-spec:end') < content.indexOf('# 原有规则'), '用户内容应在管理段之后');
    const skill = await readFile(path.join(root, 'shared', 'lm-spec', 'SKILL.md'), 'utf8');
    assert.match(skill, /name: lm-spec/);
    // 文案按本次用户选择渲染：流程、默认流程、文档根目录与模式代入模板占位符。
    assert.match(skill, /启用流程 standard，默认流程 standard，文档根目录 docs，功能说明按模块或能力组织/);
    assert.match(skill, /未登记额外技能与 MCP/);
    // 技能须把"取生效配置"指向 lm-spec config，而不是让 AI 自己读两个文件合并。
    assert.match(skill, /lm-spec config/);
    assert.match(skill, /不要自己读两个文件手工合并|不要自己.*合并/);
    assert.doesNotMatch(skill, /\{[a-zA-Z_]/, '渲染后不应残留占位符');
    const second = await previewInit(project, selection);
    await applyInit(project, second);
    assert.equal(await readFile(agents, 'utf8'), content);
  } finally {
    if (previous === undefined) delete process.env.LM_SPEC_SHARED_SKILLS; else process.env.LM_SPEC_SHARED_SKILLS = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('不完整标记和预览后 AGENTS.md 被改动时拒绝注入', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-builtin-stale-'));
  const previous = process.env.LM_SPEC_SHARED_SKILLS;
  try {
    process.env.LM_SPEC_SHARED_SKILLS = path.join(root, 'shared');
    const agents = path.join(root, 'AGENTS.md');
    const selection = { flows: ['standard'], defaultFlow: 'standard', featuresMode: 'module', agentsMd: 'inject', templates: 'skip' };
    await writeFile(agents, '<!-- lm-spec:begin -->\n');
    await assert.rejects(() => previewInit(root, selection), /标记/);
    await writeFile(agents, '# 原文\n');
    const preview = await previewInit(root, selection);
    await writeFile(agents, '# 新内容\n');
    await assert.rejects(() => applyInit(root, preview), /预览之后|预览后/);
    assert.equal(await readFile(agents, 'utf8'), '# 新内容\n');
  } finally {
    if (previous === undefined) delete process.env.LM_SPEC_SHARED_SKILLS; else process.env.LM_SPEC_SHARED_SKILLS = previous;
    await rm(root, { recursive: true, force: true });
  }
});

test('公共技能文案按当前项目选择覆盖', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-builtin-dynamic-'));
  const previous = process.env.LM_SPEC_SHARED_SKILLS;
  try {
    process.env.LM_SPEC_SHARED_SKILLS = path.join(root, 'shared');
    const project = path.join(root, 'project');
    await mkdir(project);
    const skillFile = path.join(root, 'shared', 'lm-spec', 'SKILL.md');
    // page 模式 + 自定义 docsRoot + 登记资源：渲染结果与 module 默认不同。
    const preview = await previewInit(project, { flows: ['standard', 'front-end'], defaultFlow: 'front-end', featuresMode: 'page', pageSourceRoot: 'src/pages', docsRoot: 'documentation', agentsMd: 'skip', templates: 'skip' });
    await applyInit(project, preview);
    const pageSkill = await readFile(skillFile, 'utf8');
    assert.match(pageSkill, /启用流程 standard、front-end，默认流程 front-end，文档根目录 documentation，功能说明按页面组织/);
    assert.match(pageSkill, /--flow` 时使用 front-end/);
    assert.match(pageSkill, /产出落在 documentation 下/);

    // 公共 lm-spec 技能按当前项目选择覆盖；普通技能安装仍保留不覆盖。
    const other = path.join(root, 'other');
    await mkdir(other);
    const second = await previewInit(other, { flows: ['standard'], defaultFlow: 'standard', featuresMode: 'module', docsRoot: 'docs', agentsMd: 'skip', templates: 'skip' });
    await applyInit(other, second);
    assert.ok(second.sharedSkill?.files?.length, '公共 lm-spec 技能应进入覆盖计划');
    assert.ok(!second.warnings.some(warning => /不覆盖/.test(warning)), '公共 lm-spec 技能是受管资源，不应提示不覆盖');
    const moduleSkill = await readFile(skillFile, 'utf8');
    assert.match(moduleSkill, /启用流程 standard，默认流程 standard，文档根目录 docs，功能说明按模块或能力组织/);
    assert.notEqual(moduleSkill, pageSkill);
  } finally {
    if (previous === undefined) delete process.env.LM_SPEC_SHARED_SKILLS; else process.env.LM_SPEC_SHARED_SKILLS = previous;
    await rm(root, { recursive: true, force: true });
  }
});
