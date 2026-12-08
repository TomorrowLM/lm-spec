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
    const selection = { flows: ['standard'], defaultFlow: 'standard', featuresMode: 'module', agentsMd: 'inject', templates: 'skip', lmSpecSkill: true };
    const preview = await previewInit(project, selection);
    await assert.rejects(readFile(path.join(root, 'shared', 'lm-spec', 'SKILL.md')), { code: 'ENOENT' });
    assert.match(preview.files.find(file => file.path === 'AGENTS.md').content, /lm-spec/);
    await applyInit(project, preview);
    const content = await readFile(agents, 'utf8');
    assert.match(content, /# 原有规则/);
    assert.match(content, /lm-spec:begin/);
    assert.match(await readFile(path.join(root, 'shared', 'lm-spec', 'SKILL.md'), 'utf8'), /name: lm-spec/);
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
    const selection = { flows: ['standard'], defaultFlow: 'standard', featuresMode: 'module', agentsMd: 'inject', templates: 'skip', lmSpecSkill: true };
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
