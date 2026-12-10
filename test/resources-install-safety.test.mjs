import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { previewSkillInstall, applySkillInstall, installTargetDir } from '../dist/resources/skills/install.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('安装目标必须落在技能根目录内，越界名称与伪造预览都被拒绝', async () => {
  const previous = process.env.LM_SPEC_SHARED_SKILLS;
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-safe-'));
  try {
    const shared = path.join(root, 'shared');
    const project = path.join(root, 'project');
    await mkdir(shared, { recursive: true });
    await mkdir(project, { recursive: true });
    process.env.LM_SPEC_SHARED_SKILLS = shared;
    const library = path.join(root, 'library');
    await mkdir(path.join(library, 'demo'), { recursive: true });
    await writeFile(path.join(library, 'demo', 'SKILL.md'), '# demo\n');

    // 名称校验先拦住 traversal，installTargetDir 不会算出技能根目录之外的路径。
    for (const bad of ['../escape', 'a/b', '..', '.hidden']) {
      assert.throws(() => installTargetDir(project, bad, 'project'), /无效|越界/);
    }
    assert.equal(installTargetDir(project, 'demo', 'project'), path.join(project, '.agents', 'skills', 'demo'));
    assert.equal(installTargetDir(project, 'demo', 'shared'), path.join(shared, 'demo'));
    assert.throws(() => installTargetDir(project, 'demo', 'elsewhere'), /--to/);

    const preview = await previewSkillInstall(project, 'demo', 'project', library);
    // 伪造 targetDir 指向工作区之外的任意位置。
    const moved = { ...preview, targetDir: path.join(root, 'elsewhere') };
    await assert.rejects(() => applySkillInstall(project, moved), /过期|不一致/);
    // 伪造 files 里的相对路径试图逃出技能目录。
    const escaped = { ...preview, files: [{ path: '../outside.md', content: 'x' }] };
    await assert.rejects(() => applySkillInstall(project, escaped), /过期|越界/);
    assert.equal(await readFile(path.join(project, '.agents', 'skills', 'demo', 'SKILL.md'), 'utf8').catch(() => null), null, '被拒绝的预览不应写入任何文件');
  } finally {
    if (previous === undefined) delete process.env.LM_SPEC_SHARED_SKILLS;
    else process.env.LM_SPEC_SHARED_SKILLS = previous;
    await cleanupWorkspace(root);
  }
});

test('给了 --from 时不联网，来源缺失或名称不存在都直接报错', async () => {
  const previous = process.env.LM_SPEC_SHARED_SKILLS;
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-src-'));
  try {
    const project = path.join(root, 'project');
    await mkdir(project, { recursive: true });
    process.env.LM_SPEC_SHARED_SKILLS = path.join(root, 'shared');
    // 指向不存在的目录：应立即报错，而不是回退去克隆远端。
    await assert.rejects(() => previewSkillInstall(project, 'demo', 'project', path.join(root, 'nope')), /来源目录不存在/);
    const empty = path.join(root, 'empty');
    await mkdir(empty, { recursive: true });
    await assert.rejects(() => previewSkillInstall(project, 'demo', 'project', empty), /没有技能 demo/);
  } finally {
    if (previous === undefined) delete process.env.LM_SPEC_SHARED_SKILLS;
    else process.env.LM_SPEC_SHARED_SKILLS = previous;
    await cleanupWorkspace(root);
  }
});
