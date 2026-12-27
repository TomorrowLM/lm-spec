import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { submitWithRunId, rememberRunId } from './helpers/run-id.mjs';

const bin = path.resolve('bin/lm-spec.js');

function cli(root, ...args) {
  args = submitWithRunId(root, args);
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8', env: { ...process.env, APPDATA: path.join(root, 'appdata'), LM_SPEC_SHARED_SKILLS: path.join(root, 'shared-skills') } });
  let json; try { json = JSON.parse(result.stdout); } catch { /* 文本输出 */ }
  rememberRunId(root, args, json);
  return { status: result.status, text: `${result.stdout}${result.stderr}`, json };
}

const changeOf = async root => (await readdir(path.join(root, 'docs', 'design')))[0];

const initArgs = ['init', '--flows', 'front-end', '--default-flow', 'front-end', '--docs-root', 'docs'];

test('init 按流程命名空间复制模板，项目覆盖只影响对应流程模板', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-tpl-'));
  try {
    const init = cli(root, ...initArgs);
    assert.equal(init.status, 0, init.text);
    const projectSettings = parse(await readFile(path.join(root, '.spec', 'project.yaml'), 'utf8'));
    assert.equal(projectSettings.output.root, 'docs');
    assert.deepEqual(projectSettings.variables, {});
    await assert.rejects(() => readFile(path.join(root, '.spec', 'variables.yaml'), 'utf8'), { code: 'ENOENT' });
    for (const name of ['feature-design', 'task-result', 'rework', 'verification']) {
      assert.ok(init.json.created.includes(`.spec/templates/front-end/${name}.md`), `未复制模板 front-end/${name}`);
      assert.match(await readFile(path.join(root, '.spec', 'templates', 'front-end', `${name}.md`), 'utf8'), /#\s/);
    }
    assert.ok(!init.json.created.includes('.spec/templates/front-end/review.md'), 'code-check 不再复制 review 文件模板');
    assert.equal(cli(root, 'template', 'front-end/review', '--json').status, 1, '已移除的 review 文件模板不应再可用');
    for (const name of ['README', 'glossary', 'capability', 'scenario']) {
      assert.ok(init.json.created.includes(`.spec/templates/guide/${name}.md`), `未复制模板 guide/${name}`);
      assert.match(await readFile(path.join(root, '.spec', 'templates', 'guide', `${name}.md`), 'utf8'), /#\s/);
    }
    assert.ok(!init.json.created.includes('.spec/templates/front-end/implementation-plan.md'), '不应复制已移除的实施计划模板');
    await writeFile(path.join(root, '.spec', 'templates', 'front-end', 'feature-design.md'), '# 前端方案 {title}\n\n## 项目专有章节\n\n- 工单：{ticket}\n', 'utf8');
    const listed = cli(root, 'template');
    assert.equal(listed.status, 0, listed.text);
    const sources = Object.fromEntries(listed.json.templates.map(item => [item.id ?? item.name, item.source]));
    assert.equal(sources['front-end/feature-design'], '.spec/templates/front-end/feature-design.md');
    const filled = cli(root, 'template', 'front-end/evidence', '--json', '--var', 'changeId=abc,nodeId=p1-discovery,nodeName=Phase1 调研');
    assert.equal(filled.status, 0, filled.text);
    assert.match(filled.json.content, /Phase1 调研/);
    assert.match(filled.json.content, /abc/);
    assert.deepEqual(filled.json.unresolved, []);

    const unknown = cli(root, 'template', 'nope');
    assert.equal(unknown.status, 1);
    assert.match(unknown.text, /不存在/);
  } finally { await cleanupWorkspace(root); }
});

test('templates skip 不落盘模板，但内置版本仍然可用', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-tpl-skip-'));
  try {
    const init = cli(root, ...initArgs, '--templates', 'skip');
    assert.equal(init.status, 0, init.text);
    assert.ok(!init.json.created.some(item => item.startsWith('.spec/templates/')), 'skip 仍写入了模板文件');
    assert.match(init.text, /需要复制模板供定制时执行 lm-spec init --templates copy/);
    await assert.rejects(() => readFile(path.join(root, '.spec', 'templates', 'front-end', 'feature-design.md'), 'utf8'), { code: 'ENOENT' });
    const builtin = cli(root, 'template', 'front-end/feature-design', '--json');
    assert.equal(builtin.status, 0, builtin.text);
    assert.match(builtin.json.content, /# 1\. 需求概述/);
  } finally { await cleanupWorkspace(root); }
});

test('upgrade 只同步 config.flows.enabled 流程及其引用的模板', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-upgrade-enabled-'));
  try {
    const init = cli(root, ...initArgs, '--templates', 'skip');
    assert.equal(init.status, 0, init.text);
    const configFile = path.join(root, '.spec', 'config.yaml');
    const projectFile = path.join(root, '.spec', 'project.yaml');
    const initialConfig = await readFile(configFile, 'utf8');
    await writeFile(configFile, `${initialConfig.trimEnd()}\nagents:\n  recommended: copilot\noutput:\n  root: docs-legacy\n  features: { dir: old-pages }\n  design: { dir: old-design }\n`, 'utf8');
    await rm(projectFile, { force: true }); // 模拟旧项目仍把输出配置留在 config.yaml。
    const builtinTemplate = path.join(root, '.spec', 'templates', 'front-end', 'feature-design.md');
    const missingTemplate = path.join(root, '.spec', 'templates', 'front-end', 'verification.md');
    const customTemplate = path.join(root, '.spec', 'templates', 'custom', 'review.md');
    await mkdir(path.dirname(builtinTemplate), { recursive: true });
    await writeFile(builtinTemplate, '# local edit\n');
    await mkdir(path.dirname(customTemplate), { recursive: true });
    await writeFile(customTemplate, '# team custom\n');
    const upgraded = cli(root, 'upgrade');
    assert.equal(upgraded.status, 0, upgraded.text);
    assert.ok(upgraded.json.updated.includes('.spec/templates/front-end/verification.md'), 'upgrade 应补齐启用流程引用的缺失模板');
    assert.ok(await readFile(path.join(root, '.spec', 'flows', 'front-end.yaml'), 'utf8'));
    await assert.rejects(() => readFile(path.join(root, '.spec', 'flows', 'standard.yaml'), 'utf8'), { code: 'ENOENT' });
    await assert.rejects(() => readFile(path.join(root, '.spec', 'templates', 'standard', 'requirements.md'), 'utf8'), { code: 'ENOENT' });
    assert.match(await readFile(builtinTemplate, 'utf8'), /需求概述/);
    assert.match(await readFile(missingTemplate, 'utf8'), /验证与验收/);
    assert.equal(await readFile(customTemplate, 'utf8'), '# team custom\n');
    assert.match(await readFile(configFile, 'utf8'), /recommended: copilot/, 'upgrade 必须保留团队推荐 Agent');
    const projectSettings = parse(await readFile(projectFile, 'utf8'));
    assert.equal(projectSettings.output.root, 'docs-legacy', 'upgrade 应把旧 config.yaml 的 output 迁入 project.yaml');
    assert.equal(projectSettings.variables.output, undefined, '项目变量里不能重复嵌入 output');
    await assert.rejects(() => readFile(path.join(root, '.spec', 'variables.yaml'), 'utf8'), { code: 'ENOENT' });
  } finally { await cleanupWorkspace(root); }
});

test('upgrade 将旧 variables.yaml 的重复 output 迁移到 project.yaml 并移除旧文件', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-upgrade-project-file-'));
  try {
    const init = cli(root, ...initArgs, '--templates', 'skip');
    assert.equal(init.status, 0, init.text);
    const projectFile = path.join(root, '.spec', 'project.yaml');
    const canonical = parse(await readFile(projectFile, 'utf8'));
    canonical.output.design.specDir = 'spec'; // 旧版项目曾声明 spec 子目录，但该输出已废弃。
    let legacy = canonical;
    for (let depth = 0; depth < 3; depth++) {
      legacy = { version: 1, variables: legacy, output: canonical.output, templates: canonical.templates };
    }
    await rm(projectFile, { force: true });
    const legacyFile = path.join(root, '.spec', 'variables.yaml');
    await writeFile(legacyFile, JSON.stringify(legacy), 'utf8');

    const upgraded = cli(root, 'upgrade');
    assert.equal(upgraded.status, 0, upgraded.text);
    assert.ok(upgraded.json.updated.includes('.spec/project.yaml'));
    assert.ok(upgraded.json.updated.includes('.spec/variables.yaml'));
    const projectSettings = parse(await readFile(projectFile, 'utf8'));
    assert.deepEqual(projectSettings.variables, {});
    assert.equal(projectSettings.output.root, 'docs');
    assert.equal(projectSettings.output.design.specDir, undefined, '迁移结果不能保留已废弃的 spec 输出目录');
    await assert.rejects(() => readFile(legacyFile, 'utf8'), { code: 'ENOENT' });
    const cached = parse(await readFile(path.join(root, '.spec', '.cache', 'config.yaml'), 'utf8'));
    assert.equal(cached.variables.output, undefined);
    assert.equal(cached.output.root, 'docs');
  } finally { await cleanupWorkspace(root); }
});

test('upgrade 为当前流程补齐 project.yaml', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-upgrade-legacy-flow-'));
  try {
    const init = cli(root, ...initArgs, '--templates', 'skip');
    assert.equal(init.status, 0, init.text);
    const flowFile = path.join(root, '.spec', 'flows', 'front-end.yaml');
    const projectFile = path.join(root, '.spec', 'project.yaml');
    const flow = await readFile(flowFile, 'utf8');
    await rm(projectFile, { force: true });

    const applied = cli(root, 'upgrade');
    assert.equal(applied.status, 0, applied.text);
    assert.ok(applied.json.updated.includes('.spec/project.yaml'));
    assert.match(await readFile(projectFile, 'utf8'), /output:/);
    assert.ok(await readFile(path.join(root, '.spec', '.cache', 'config.yaml'), 'utf8'));
  } finally { await cleanupWorkspace(root); }
});

test('review --rework 将模板内容追加到任务文档并填入返工信息', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-tpl-rework-'));
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'flows', 'standard.yaml'), [
      'version: 2', 'name: standard', 'nodes:',
      '  - id: discovery', '    name: 调研', '    type: agent', '    lifecycle: { routing: [{ id: discovery-task-registration, trigger: 任务方案确认后登记, then: { action: task.register } }] }',
      '    outputs:', '      - { template: standard/requirements, file: "{output.root}/{output.design.dir}/{output.design.folder}/{output.design.entry}" }', '',
    ].join('\n'));
    assert.equal(cli(root, 'init', '--flows', 'standard', '--default-flow', 'standard', '--docs-root', 'docs').status, 0);
    await writeFile(path.join(root, '.spec', 'templates', 'standard', 'rework.md'), '# 返工 {attempt}\n- 任务 {taskId}：{taskTitle}\n- 下一版结果：{nextResultFile}\n\n## 问题\n\n{reviewNote}\n', 'utf8');
    assert.equal(cli(root, 'task', 'start', 'fix', '--title', '修复导出').status, 0);
    const id = await changeOf(root);
    cli(root, 'task', 'add', 'discovery', '--title', '调研', '--change', id);
    cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    const changeDir = path.join(root, 'docs', 'design', id);
    await writeFile(path.join(changeDir, 'index.md'), '# 调研结论\n补充内容避免产出为空\n', 'utf8');
    await writeFile(path.join(changeDir, 'results', 'task-0001.md'), '# 结果 v1\n', 'utf8');
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '完成', '--change', id).status, 0, 'submit 应通过');
    const reviewed = cli(root, 'task', 'review', 'task-0001', '--rework', '--note', '缺少权限口径', '--change', id);
    assert.equal(reviewed.status, 0, reviewed.text);
    assert.equal(reviewed.json.taskFile, `docs/design/${id}/tasks/task-0001.md`);
    const text = await readFile(path.join(root, reviewed.json.taskFile), 'utf8');
    assert.match(text, /### R1 \(rework-1\)/);
    assert.match(text, /任务 task-0001：调研/);
    assert.match(text, /缺少权限口径/);
    assert.match(text, /下一版结果：docs\/design\/[^/]+\/results\/task-0001\.md/);
    await assert.rejects(readdir(path.join(root, 'docs', 'design', id, 'reworks')), { code: 'ENOENT' });
  } finally { await cleanupWorkspace(root); }
});
