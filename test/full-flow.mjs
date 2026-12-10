// 手动全流程验证：node test/full-flow.mjs
// 目标：把 standard 的 9 个节点全部推到终态，确认 check 真的能通过。
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const bin = path.resolve('bin/lm-spec.js');
const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-full-'));
const failures = [];

function run(...args) {
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8' });
  let json; try { json = JSON.parse(result.stdout); } catch { /* 文本输出 */ }
  return { status: result.status, text: `${result.stdout}${result.stderr}`, json };
}

function expectOk(label, ...args) {
  const result = run(...args);
  if (result.status !== 0) failures.push(`${label} 失败(exit ${result.status}): ${result.text.trim().slice(0, 300)}`);
  return result;
}

expectOk('init', 'init', '--flows', 'standard,front-end', '--default-flow', 'standard', '--features-mode', 'page', '--page-source-root', 'src/pages', '--docs-root', 'docs');
const started = expectOk('start', 'task', 'start', 'demo', '--title', '订单导出');
const changeId = started.json?.message?.match(/需求已创建：(\S+)/)?.[1] ?? (await readdir(path.join(root, 'docs', 'design')))[0];
const changeDir = path.join(root, 'docs', 'design', changeId);
await mkdir(path.join(changeDir, 'spec'), { recursive: true });

// 每个 agent 节点：建任务 → 派发 → 写产出 → submit → review。
async function completeAgent(nodeId, title, outputs) {
  const added = expectOk(`task add ${nodeId}`, 'task', 'add', nodeId, '--title', title);
  const taskId = added.json?.message?.match(/任务已登记：(\S+)/)?.[1];
  if (!taskId) { failures.push(`${nodeId} 未拿到任务 ID`); return; }
  expectOk(`dispatch ${nodeId}`, 'task', 'dispatch', taskId, '--manual');
  const listed = run('task', 'show', taskId);
  const resultFile = listed.json?.task?.resultFile;
  if (resultFile) {
    const absolute = path.join(root, ...resultFile.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `# ${title} 结果\n\n已完成并记录验证过程。\n`, 'utf8');
  }
  for (const relative of outputs) {
    const absolute = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `# ${title}\n\n实际产出内容。\n`, 'utf8');
  }
  expectOk(`submit ${nodeId}`, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', `${title} 已完成`);
  expectOk(`review ${nodeId}`, 'task', 'review', taskId, '--pass', '--note', '与结果文件一致，通过');
}

const entry = `docs/design/${changeId}/index.md`;
const plan = `docs/design/${changeId}/spec/implementation-plan.md`;

// module 模式已改为 page，功能说明用 --page；这里保留 standard 的模块写法用于对比。
await completeAgent('discovery', '需求调研', [entry]);
expectOk('confirm 需求', 'task', 'confirm', 'discovery-approval', '--note', '范围与验收标准已确认');
await completeAgent('design-and-plan', '方案与计划', [plan]);
expectOk('confirm 方案', 'task', 'confirm', 'plan-approval', '--note', '方案与实施计划已确认');
await completeAgent('implementation', '编码实现', []);
await completeAgent('verification', '验证与验收', []);
await completeAgent('review', '主 Agent 审查', []);
// doc 节点不派任务：经 feature preview / apply 确认后落库并推进。
expectOk('feature preview', 'feature', 'preview', '--page', 'orders/export', '--content', '# 订单导出\n\n支持按条件导出订单。\n');
const appliedFeature = expectOk('feature apply', 'feature', 'apply');
console.log(`feature apply => ${JSON.stringify(appliedFeature.json)}`);
await completeAgent('delivery', '交付收尾', []);

const status = run('task', 'status');
console.log(status.text);
const checked = run('task', 'check');
console.log(`check exit=${checked.status}`);
console.log(checked.text.slice(0, 1200));

// 第二条流程：front-end（末节点为 approval，含 check 节点）
const pageStart = expectOk('start page', 'task', 'start', 'orders-page', '--title', '订单列表页', '--flow', 'front-end');
const pageId = pageStart.json?.message?.match(/需求已创建：(\S+)/)?.[1];
if (pageId) {
  const pageRef = `docs/design/${pageId}`;
  const pageNodes = [
    ['p1-discovery', '页面调研', [`${pageRef}/index.md`], 'p1-approval'],
    ['p2-design', '页面方案', [`${pageRef}/spec/01-design.md`], 'p2-approval'],
    ['p3-split', '任务拆分', [`${pageRef}/spec/implementation-plan.md`], 'p3-approval'],
    ['p4-implement', '页面实现', [], null],
    ['p4-merge-check', '合流检查', [`${pageRef}/evidence/p4-merge-check.md`], null],
    ['p5-verify', '自动化验收', [], null],
    ['p5-review', '代码审查', [], 'p5-approval'],
  ];
  const savedChange = changeId;
  for (const [nodeId, title, outputs, approval] of pageNodes) {
    const added = run('task', 'add', nodeId, '--title', title, '--change', pageId);
    if (added.status !== 0) { failures.push(`page ${nodeId} 建任务失败: ${added.text.trim().slice(0, 200)}`); break; }
    const taskId = added.json?.message?.match(/任务已登记：(\S+)/)?.[1];
    expectOk(`page dispatch ${nodeId}`, 'task', 'dispatch', taskId, '--manual', '--change', pageId);
    const shown = run('task', 'show', taskId, '--change', pageId);
    const resultFile = shown.json?.task?.resultFile;
    if (resultFile) {
      const absolute = path.join(root, ...resultFile.split('/'));
      await mkdir(path.dirname(absolute), { recursive: true });
      // p2-design 声明了 sources 必填记录字段，补齐后 L12 才不该再提示。
      const sourceRecord = nodeId === 'p2-design'
        ? '\n- tool: get_swagger\n- source: Apifox\n- result: 3 个接口\n- fallbackReason: 无\n'
        : '';
      await writeFile(absolute, `# ${title} 结果\n\n已完成。${sourceRecord}\n`, 'utf8');
    }
    for (const relative of outputs) {
      const absolute = path.join(root, ...relative.split('/'));
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, `# ${title}\n\n实际产出。\n`, 'utf8');
    }
    expectOk(`page submit ${nodeId}`, 'task', 'submit', taskId, '--status', 'succeeded', '--summary', `${title} 完成`, '--change', pageId);
    expectOk(`page review ${nodeId}`, 'task', 'review', taskId, '--pass', '--note', '通过', '--change', pageId);
    if (approval) expectOk(`page confirm ${approval}`, 'task', 'confirm', approval, '--note', '已确认', '--change', pageId);
  }
  expectOk('page feature preview', 'feature', 'preview', '--page', 'orders/list', '--content', '# 订单列表页\n\n展示与筛选。\n', '--change', pageId);
  expectOk('page feature apply', 'feature', 'apply', '--change', pageId);
  expectOk('page confirm delivery', 'task', 'confirm', 'p6-delivery', '--note', '交付确认', '--change', pageId);
  const pageCheck = run('task', 'check', '--change', pageId);
  console.log(`\npage check exit=${pageCheck.status} flowStatus=${pageCheck.json?.flowStatus}`);
  if (pageCheck.json?.findings?.length) console.log(JSON.stringify(pageCheck.json.findings, null, 2).slice(0, 800));
  void savedChange;
}

run('runtime', 'stop');
await rm(root, { recursive: true, force: true });

if (failures.length) {
  console.log('\n失败步骤：');
  for (const item of failures) console.log(`- ${item}`);
  process.exitCode = 1;
} else {
  console.log('\n全部步骤退出码为 0');
}
