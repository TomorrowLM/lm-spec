import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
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

const initArgs = ['init', '--flows', 'front-end', '--default-flow', 'front-end', '--features-mode', 'page', '--docs-root', 'docs'];

test('init 复制内置模板，简报套用骨架，项目同名文件覆盖内置版本', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-tpl-'));
  try {
    const init = cli(root, ...initArgs);
    assert.equal(init.status, 0, init.text);
    for (const name of ['requirements', 'design', 'plan', 'rework', 'evidence', 'feature']) {
      assert.ok(init.json.created.includes(`.spec/templates/${name}.md`), `未复制模板 ${name}`);
      assert.match(await readFile(path.join(root, '.spec', 'templates', `${name}.md`), 'utf8'), /^# /);
    }

    await writeFile(path.join(root, '.spec', 'templates', 'requirements.md'), '# 自定义需求骨架 {title}\n\n## 项目专有章节\n\n- 工单：{ticket}\n', 'utf8');

    assert.equal(cli(root, 'task', 'start', 'orders', '--title', '订单列表页').status, 0);
    const id = await changeOf(root);
    cli(root, 'task', 'add', 'p1-discovery', '--title', '页面调研', '--change', id);
    const dispatched = cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id);
    assert.equal(dispatched.status, 0, dispatched.text);
    const brief = await readFile(path.join(root, 'docs', 'design', id, 'tasks', 'task-0001.md'), 'utf8');
    assert.match(brief, /自定义需求骨架 订单列表页/, `简报未套用项目模板：\n${brief}`);
    assert.match(brief, /项目专有章节/);
    // 覆盖文件里的未知占位符要显式报告，不能静默留空。
    assert.match(brief, /未替换占位符 ticket/);

    // 走完 Phase1 闸门后，design 节点套用内置模板，不受 requirements 覆盖影响。
    const changeDir = path.join(root, 'docs', 'design', id);
    await writeFile(path.join(changeDir, 'index.md'), '# 调研\n已有内容\n', 'utf8');
    await writeFile(path.join(changeDir, 'results', 'task-0001.md'), '# 结果\n', 'utf8');
    assert.equal(cli(root, 'task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '完成', '--change', id).status, 0);
    assert.equal(cli(root, 'task', 'review', 'task-0001', '--pass', '--note', '通过', '--change', id).status, 0);
    assert.equal(cli(root, 'task', 'confirm', 'p1-approval', '--note', '范围确认', '--change', id).status, 0);

    cli(root, 'task', 'add', 'p2-design', '--title', '页面方案', '--change', id);
    const second = cli(root, 'task', 'dispatch', 'task-0002', '--manual', '--change', id);
    assert.equal(second.status, 0, second.text);
    const brief2 = await readFile(path.join(root, 'docs', 'design', id, 'tasks', 'task-0002.md'), 'utf8');
    assert.match(brief2, /技术方案/);
    assert.ok(!/自定义需求骨架/.test(brief2), 'design 节点误用了 requirements 覆盖');

    const listed = cli(root, 'template');
    assert.equal(listed.status, 0, listed.text);
    const sources = Object.fromEntries(listed.json.templates.map(item => [item.name, item.source]));
    // 本次初始化复制了全部模板，因此六个来源都指向项目目录。
    for (const name of ['requirements', 'design', 'plan', 'rework', 'evidence', 'feature']) {
      assert.equal(sources[name], `.spec/templates/${name}.md`);
    }

    const filled = cli(root, 'template', 'evidence', '--json', '--var', 'changeId=abc,nodeId=p1-discovery,nodeName=Phase1 调研');
    assert.equal(filled.status, 0, filled.text);
    assert.match(filled.json.content, /^# 节点证据：Phase1 调研/);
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
    assert.match(init.text, /需要定制时执行 lm-spec init --templates copy/);
    await assert.rejects(() => readFile(path.join(root, '.spec', 'templates', 'requirements.md'), 'utf8'), { code: 'ENOENT' });

    // 未落盘时 resolveTemplate 回退内置版本，start 与 dispatch 不受影响。
    assert.equal(cli(root, 'task', 'start', 'orders', '--title', '订单列表页').status, 0);
    const id = await changeOf(root);
    cli(root, 'task', 'add', 'p1-discovery', '--title', '页面调研', '--change', id);
    assert.equal(cli(root, 'task', 'dispatch', 'task-0001', '--manual', '--change', id).status, 0);
    const brief = await readFile(path.join(root, 'docs', 'design', id, 'tasks', 'task-0001.md'), 'utf8');
    assert.match(brief, /需求与现状调研/);
    assert.match(brief, /内置 requirements\.md/);
  } finally { await cleanupWorkspace(root); }
});

test('review --rework 生成的返工文档使用模板并填入迭代信息', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-tpl-rework-'));
  try {
    assert.equal(cli(root, 'init', '--flows', 'standard', '--default-flow', 'standard', '--features-mode', 'module', '--docs-root', 'docs').status, 0);
    await writeFile(path.join(root, '.spec', 'templates', 'rework.md'), '# 返工 {attempt}\n- 任务 {taskId}：{taskTitle}\n- 下一版结果：{nextResultFile}\n\n## 问题\n\n{reviewNote}\n', 'utf8');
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
    const reworkFile = path.join(root, reviewed.json.reworkFile.split('/').join(path.sep));
    const text = await readFile(reworkFile, 'utf8');
    assert.match(text, /^# 返工 1/);
    assert.match(text, /任务 task-0001：调研/);
    assert.match(text, /缺少权限口径/);
    assert.match(text, /下一版结果：docs\/design\/[^/]+\/results\/task-0001\.md/);
  } finally { await cleanupWorkspace(root); }
});
