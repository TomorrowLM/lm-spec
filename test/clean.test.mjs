import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { applyClean, previewClean } from '../dist/project/clean/index.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

const AGENTS_MD_BEGIN = '<!-- lm-spec:begin · written by lm-spec init -->';
const AGENTS_MD_END = '<!-- lm-spec:end -->';

/** 构造一个隔离环境：项目目录、公共技能目录、GitNexus 全局目录各一份。 */
async function workspace({ agentsMd, shared = true, registry, specGitNexus = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-clean-'));
  const project = path.join(root, 'project');
  const sharedRoot = path.join(root, 'shared-skills');
  const gnxHome = path.join(root, 'gitnexus-home');
  await mkdir(project, { recursive: true });
  await mkdir(path.join(project, '.spec', 'flows'), { recursive: true });
  await mkdir(path.join(project, '.spec', 'templates'), { recursive: true });
  await writeFile(path.join(project, '.spec', 'config.yaml'), 'flows:\n  enabled:\n    - standard\n', 'utf8');
  await writeFile(path.join(project, '.spec', 'user.yaml'), 'initialization:\n  template: standard\n', 'utf8');
  await writeFile(path.join(project, '.spec', 'templates', 'plan.md'), '# 计划模板\n', 'utf8');
  await writeFile(path.join(project, '.spec', 'flows', 'standard.yaml'), 'name: standard\n', 'utf8');
  if (agentsMd !== undefined) await writeFile(path.join(project, 'AGENTS.md'), agentsMd, 'utf8');
  if (specGitNexus) await mkdir(path.join(project, '.spec', '.gitnexus'), { recursive: true });
  if (shared) {
    await mkdir(path.join(sharedRoot, 'lm-spec'), { recursive: true });
    await writeFile(path.join(sharedRoot, 'lm-spec', 'SKILL.md'), '# lm-spec\n', 'utf8');
    // 同级其他技能必须保留，验证只删 lm-spec 子目录。
    await mkdir(path.join(sharedRoot, 'other-skill'), { recursive: true });
    await writeFile(path.join(sharedRoot, 'other-skill', 'SKILL.md'), '# other\n', 'utf8');
  }
  if (registry !== undefined) {
    await mkdir(gnxHome, { recursive: true });
    await writeFile(path.join(gnxHome, 'registry.json'), JSON.stringify(registry, null, 2), 'utf8');
  }
  const environment = { ...process.env, LM_SPEC_SHARED_SKILLS: sharedRoot, GITNEXUS_HOME: gnxHome, HOME: root, USERPROFILE: root };
  delete environment.GITNEXUS_STORAGE_PATH;
  delete environment.GITNEXUS_STORAGE_ROOT;
  return { root, project, sharedRoot, gnxHome, environment };
}

const gone = async (file) => access(file).then(() => false, () => true);
const managed = (extra = '# 用户自己的说明\n') => `${extra}\n${AGENTS_MD_BEGIN}\n以下内容由 lm-spec 初始化管理，请勿在标记内手工修改。\n\n- 条目一\n${AGENTS_MD_END}\n`;

test('完整清除 .spec、AGENTS.md 标记段与公共技能，预览阶段不写盘', async () => {
  const { root, project, sharedRoot, environment } = await workspace({ agentsMd: managed() });
  try {
    const preview = await previewClean(project, { environment });
    assert.equal(preview.empty, false);
    assert.equal(preview.spec.exists, true);
    assert.equal(preview.agentsMd.action, 'strip');
    assert.equal(preview.sharedSkill.willRemove, true);
    // 预览只读：执行前所有目标仍在。
    assert.equal(await gone(path.join(project, '.spec')), false);
    assert.equal(await gone(path.join(sharedRoot, 'lm-spec')), false);

    const result = await applyClean(project, preview, { environment });
    assert.deepEqual(result.removed, ['.spec']);
    assert.match(result.agentsMd, /标记段/);
    assert.match(result.sharedSkill, /已删除公共技能/);
    assert.equal(await gone(path.join(project, '.spec')), true);
    assert.equal(await gone(path.join(sharedRoot, 'lm-spec')), true);
    assert.equal(await gone(path.join(sharedRoot, 'other-skill')), false, '同级其他技能不得受影响');
    // 用户自有内容保留，lm-spec 段落消失。
    const agents = await readFile(path.join(project, 'AGENTS.md'), 'utf8');
    assert.match(agents, /用户自己的说明/);
    assert.doesNotMatch(agents, /lm-spec:begin/);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('AGENTS.md 仅等于 init 模板时整文件删除', async () => {
  const template = ['# 项目研发约定', '', '本文件由 lm-spec 初始化生成，请按项目实际情况补充，后续初始化不会覆盖修改。', '',
    '- 需求、方案、任务与验收记录位于配置指定的文档目录，流程由 `.spec/config.yaml` 选择。',
    '- 修改代码前先确认范围与验收标准；无法确认的关键问题交用户决定，不做无依据猜测。',
    '- 执行 lm-spec 流程节点时按节点声明使用技能与 MCP，缺失资料时如实标注为未验证。', ''].join('\n');
  const { root, project, environment } = await workspace({ agentsMd: template });
  try {
    const preview = await previewClean(project, { environment });
    assert.equal(preview.agentsMd.action, 'delete');
    await applyClean(project, preview, { environment });
    assert.equal(await gone(path.join(project, 'AGENTS.md')), true);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('AGENTS.md 标记不完整时拒绝清理且不改动任何文件', async () => {
  const { root, project, environment } = await workspace({ agentsMd: `# 项目\n\n${AGENTS_MD_BEGIN}\n只有开始标记\n` });
  try {
    await assert.rejects(() => previewClean(project, { environment }), /标记不完整/);
    assert.equal(await gone(path.join(project, '.spec')), false, '预览失败不得删除 .spec');
  } finally {
    await cleanupWorkspace(root);
  }
});

test('--keep-shared 保留项目外公共技能', async () => {
  const { root, project, sharedRoot, environment } = await workspace({ agentsMd: managed('# 说明\n'), shared: true });
  try {
    const preview = await previewClean(project, { keepShared: true, environment });
    assert.equal(preview.sharedSkill.exists, true);
    assert.equal(preview.sharedSkill.willRemove, false);
    await applyClean(project, preview, { environment });
    assert.equal(await gone(path.join(project, '.spec')), true);
    assert.equal(await gone(path.join(sharedRoot, 'lm-spec')), false);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('删除 .spec/.gitnexus 时同步注销注册表条目，其余仓库保留', async () => {
  const registry = [
    { name: 'other', path: 'D:\\other\\repo', storagePath: 'D:\\other\\repo\\.gitnexus' },
    { name: 'project', path: path.resolve(process.platform === 'win32' ? 'c:\\tmp' : '/tmp'), storagePath: 'x' },
  ];
  const { root, project, gnxHome, environment } = await workspace({ agentsMd: managed(), registry, specGitNexus: true });
  try {
    // 让注册表指向本次的临时项目路径。
    registry[1] = { name: 'project', path: path.resolve(project), storagePath: path.join(project, '.spec', '.gitnexus') };
    await writeFile(path.join(gnxHome, 'registry.json'), JSON.stringify(registry, null, 2), 'utf8');

    const preview = await previewClean(project, { environment });
    assert.equal(preview.spec.hasGitNexus, true);
    assert.equal(preview.registry.willRemove, true);
    const result = await applyClean(project, preview, { environment });
    assert.match(result.registry, /注销本仓库/);

    const after = JSON.parse(await readFile(path.join(gnxHome, 'registry.json'), 'utf8'));
    assert.equal(after.length, 1);
    assert.equal(after[0].name, 'other', '其他仓库条目必须保留');
    assert.equal(await gone(path.join(project, '.spec')), true);

    // 幂等：再次预览时 .spec 已不存在，不再涉及注册表。
    const again = await previewClean(project, { environment });
    assert.equal(again.spec.exists, false);
    assert.equal(again.registry.willRemove, false);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('项目未初始化时报告空操作，不删除用户目录内容', async () => {
  const { root, project, sharedRoot, environment } = await workspace({ agentsMd: '# 与 lm-spec 无关\n', shared: true });
  await (await import('node:fs/promises')).rm(path.join(project, '.spec'), { recursive: true, force: true });
  await (await import('node:fs/promises')).rm(path.join(sharedRoot, 'lm-spec'), { recursive: true, force: true });
  try {
    const preview = await previewClean(project, { environment });
    assert.equal(preview.empty, true);
    const result = await applyClean(project, preview, { environment });
    assert.deepEqual(result.removed, []);
    assert.ok(result.warnings.some(item => /没有可清除内容/.test(item)));
    // 无关的 AGENTS.md 与同级技能保持原样。
    assert.equal((await readFile(path.join(project, 'AGENTS.md'), 'utf8')).trim(), '# 与 lm-spec 无关');
    assert.equal(await gone(path.join(sharedRoot, 'other-skill')), false);
  } finally {
    await cleanupWorkspace(root);
  }
});

test('预览之后文件被改动则拒绝执行，避免覆盖他人修改', async () => {
  const { root, project, environment } = await workspace({ agentsMd: managed() });
  try {
    const preview = await previewClean(project, { environment });
    await writeFile(path.join(project, 'AGENTS.md'), managed('# 预览后被改动的内容\n'), 'utf8');
    await assert.rejects(() => applyClean(project, preview, { environment }), /预览之后已变化|过期或内容变化/);
    assert.equal(await gone(path.join(project, '.spec')), false);
  } finally {
    await cleanupWorkspace(root);
  }
});
