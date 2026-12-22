// 手动全流程验证：node --import ./test/helpers/isolate.mjs test/full-flow.mjs
// 目标：把 standard 和 front-end 的所有节点推到终态，确认 check 真的能通过。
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

expectOk('init', 'init', '--flows', 'standard,front-end', '--default-flow', 'standard', '--docs-root', 'docs');
const started = expectOk('start', 'task', 'start', 'demo', '--title', '订单导出');
const changeId = started.json?.message?.match(/需求已创建：(\S+)/)?.[1] ?? (await readdir(path.join(root, 'docs', 'design')))[0];
const changeDir = path.join(root, 'docs', 'design', changeId);

// 普通阶段写 outputs 后 complete；只有 tasks.mode 为 plan 的节点创建编码任务。
async function completeNode(nodeId, outputs) {
  for (const relative of outputs) {
    const absolute = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `# ${nodeId}\n\n实际产出内容。\n`, 'utf8');
  }
  expectOk(`complete ${nodeId}`, 'node', 'complete', nodeId, ...(['review','verification'].includes(nodeId)?['--result-json','{"status":"passed"}']:[]));
}

const entry = `docs/design/${changeId}/index.md`;

// 项目地图按业务能力组织；流程模板仍可按页面或模块业务拆分任务。
await completeNode('discovery', [entry]);
expectOk('confirm 需求', 'task', 'confirm', 'discovery-approval', '--note', '范围与验收标准已确认');
await completeNode('design-and-plan', [entry]);
expectOk('confirm 方案', 'task', 'confirm', 'plan-approval', '--note', '方案与实施计划已确认');
expectOk('选择标准任务默认执行方式','node','input','implementation','--answers-json','{"defaultExecution":"inline"}');
const standardTaskResult = expectOk('task add implementation', 'task', 'add', 'implementation', '--title', '订单导出实现');
const standardTaskId = standardTaskResult.json?.message?.match(/任务已登记：(\S+)/)?.[1];
const standardDispatch = expectOk('dispatch implementation', 'task', 'dispatch', standardTaskId, '--manual');
const standardRunId = standardDispatch.json?.runId;
const standardTaskView = run('task', 'show', standardTaskId);
const standardResultPath = path.join(root, ...standardTaskView.json.task.resultFile.split('/'));
await mkdir(path.dirname(standardResultPath), { recursive: true });
await writeFile(standardResultPath, '# 订单导出实现结果\n\n实现完成并记录验证过程。\n', 'utf8');
expectOk('submit implementation', 'task', 'submit', standardTaskId, '--status', 'succeeded', '--summary', '实现完成', '--run-id', standardRunId);
expectOk('review implementation', 'task', 'review', standardTaskId, '--pass', '--note', '通过');
await completeNode('review', [`docs/design/${changeId}/evidence/review.md`]);
expectOk('选择验收方式','node','input','verification','--answers-json','{"validationMode":"manual"}');
await completeNode('verification', [`docs/design/${changeId}/evidence/verification.md`]);
expectOk('确认验收','node','input','verification-approval','--answers-json','{"decision":"accept"}');
expectOk('guide preview', 'guide', 'preview', '--target', 'README.md', '--content', '# 项目能力地图\n\n- [订单导出](capabilities/orders-export.md)\n');
expectOk('确认地图','task','confirm','guide-approval','--note','同意');
const appliedGuide = expectOk('guide apply', 'guide', 'apply');
console.log(`guide apply => ${JSON.stringify(appliedGuide.json)}`);
await completeNode('delivery', [entry]);
expectOk('确认交付','task','confirm','delivery-approval','--note','同意');

const status = run('task', 'status');
console.log(status.text);
const checked = run('task', 'check');
console.log(`check exit=${checked.status}`);
console.log(checked.text.slice(0, 1200));

// 第二条流程：front-end（末节点为 human）
const pageStart = expectOk('start page', 'task', 'start', 'orders-page', '--title', '订单列表页', '--flow', 'front-end');
const pageId = pageStart.json?.message?.match(/需求已创建：(\S+)/)?.[1];
if (pageId) {
  const pageRef = `docs/design/${pageId}`;
  const writePageOutput = async (relative, title) => {
    const absolute = path.join(root, ...relative.split('/'));
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, `# ${title}\n\n实际产出与验证记录。\n`, 'utf8');
  };
  expectOk('选择调研资源','node','input','p1-discovery','--answers-json','{"resources":["all"]}','--change',pageId);
  expectOk('page complete p1-discovery', 'node', 'complete', 'p1-discovery', '--change', pageId);
  expectOk('page confirm p1-approval', 'task', 'confirm', 'p1-approval', '--note', '范围已确认', '--change', pageId);
  expectOk('page complete p2-summary', 'node', 'complete', 'p2-summary', '--change', pageId);
  expectOk('page confirm p2-approval', 'task', 'confirm', 'p2-approval', '--note', '技术要点已确认', '--change', pageId);
  await writePageOutput(`${pageRef}/index.md`, '订单列表页完整技术文档');
  expectOk('page complete p2-document', 'node', 'complete', 'p2-document', '--change', pageId);

  const planTask = expectOk('page task add p3-split', 'task', 'add', 'p3-split', '--title', '订单列表页实现', '--mode', 'inline', '--change', pageId);
  const planTaskId = planTask.json?.message?.match(/任务已登记：(\S+)/)?.[1];
  expectOk('page complete p3-split', 'node', 'complete', 'p3-split', '--change', pageId);
  expectOk('选择前端任务默认执行方式','node','input','p4-implement','--answers-json','{"defaultExecution":"subagent"}','--change',pageId);
  const dispatch = expectOk('page dispatch implementation', 'task', 'dispatch', planTaskId, '--manual', '--change', pageId);
  const runId = dispatch.json?.runId;
  const planTaskView = run('task', 'show', planTaskId, '--change', pageId);
  await writePageOutput(planTaskView.json.task.resultFile, '订单列表页实现结果');
  expectOk('page submit implementation', 'task', 'submit', planTaskId, '--status', 'succeeded', '--summary', '实现完成', '--run-id', runId, '--change', pageId);
  expectOk('page review implementation', 'task', 'review', planTaskId, '--pass', '--note', '通过', '--change', pageId);
  await writePageOutput(`${pageRef}/evidence/p5-review.md`, '代码审查');
  expectOk('page complete p5-review', 'node', 'complete', 'p5-review', '--result-json','{"status":"passed"}', '--change', pageId);
  await writePageOutput(`${pageRef}/evidence/p5-verify.md`, '人工验收');
  expectOk('人工验收','node','input','p5-verify','--answers-json','{"validationMode":"manual","visualVerification":false}','--change',pageId);
  expectOk('page complete p5-verify', 'node', 'complete', 'p5-verify', '--result-json','{"status":"passed"}', '--change', pageId);
  expectOk('page confirm p5-approval', 'node','input','p5-approval','--answers-json','{"decision":"accept"}', '--change', pageId);
  expectOk('page guide preview', 'guide', 'preview', '--target', 'README.md', '--content', '# 项目能力地图\n\n- [订单列表](capabilities/orders-list.md)\n', '--change', pageId);
  expectOk('确认地图','task','confirm','p6-guide-approval','--note','同意','--change',pageId);
  expectOk('page guide apply', 'guide', 'apply', '--change', pageId);
  expectOk('page confirm delivery', 'task', 'confirm', 'p6-delivery', '--note', '交付确认', '--change', pageId);
  const pageCheck = run('task', 'check', '--change', pageId);
  console.log(`\npage check exit=${pageCheck.status} flowStatus=${pageCheck.json?.flowStatus}`);
  if (pageCheck.json?.findings?.length) console.log(JSON.stringify(pageCheck.json.findings, null, 2).slice(0, 800));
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
