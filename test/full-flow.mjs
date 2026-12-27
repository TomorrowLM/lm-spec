// 手动全流程验证：node --import ./test/helpers/isolate.mjs test/full-flow.mjs
// 目标：按当前 v2 协议走完 standard 与 front-end，并确认 task check 通过。
import { mkdtemp, mkdir, writeFile, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const bin = path.resolve('bin/lm-spec.js');
const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-full-'));
const failures = [];

function run(...args) {
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8' });
  let json;
  try { json = JSON.parse(result.stdout); } catch { /* text output */ }
  return { status: result.status, text: `${result.stdout}${result.stderr}`, json };
}

function expectOk(label, ...args) {
  const result = run(...args);
  if (result.status !== 0) failures.push(`${label} 失败(exit ${result.status}): ${result.text.trim().slice(0, 500)}`);
  return result;
}

function designArgs(designId) {
  return designId ? ['--change', designId] : [];
}

async function writeOutput(relative, content) {
  const absolute = path.join(root, ...relative.split('/'));
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content ?? '# 实际产出\n\n已完成并记录证据。\n', 'utf8');
}

async function completeNode(nodeId, outputs = [], designId, result = { status: 'passed' }) {
  for (const relative of outputs) await writeOutput(relative, `# ${nodeId}\n\n实际产出内容与验证记录。\n`);
  const scope = designArgs(designId);
  if (['review', 'p5-review'].includes(nodeId)) {
    const started = expectOk(`start ${nodeId}`, 'node', 'start', nodeId, ...scope);
    if (!started.json?.runId) {
      failures.push(`start ${nodeId} 没有返回 runId：${started.text.trim().slice(0, 500)}`);
      return;
    }
    expectOk(`complete ${nodeId}`, 'node', 'complete', nodeId,
      '--run-id', started.json.runId, '--result-json', JSON.stringify(result), ...scope);
    return;
  }
  const resultArgs = ['verification', 'p5-verify'].includes(nodeId)
    ? ['--result-json', JSON.stringify(result)] : [];
  expectOk(`complete ${nodeId}`, 'node', 'complete', nodeId, ...resultArgs, ...scope);
}

function checkFlow(label, ...args) {
  const checked = run(...args);
  console.log(`${label} check exit=${checked.status} flowStatus=${checked.json?.flowStatus}`);
  if (checked.json?.findings?.length) console.log(JSON.stringify(checked.json.findings, null, 2));
  if (checked.status !== 0 || checked.json?.passed !== true || checked.json?.flowStatus !== 'completed') {
    failures.push(`${label} 最终 check 未通过：${checked.text.trim().slice(0, 700)}`);
  }
}

try {
  expectOk('init', 'init', '--flows', 'standard,front-end', '--default-flow', 'standard', '--docs-root', 'docs');
  // 只登记 smoke 模拟可用的本机 TDD 技能；不依赖真实 MCP 或 Agent 宿主。
  await mkdir(path.join(root, '.spec'), { recursive: true });
  await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\nresources: { skills: [test-driven-development] }\n', 'utf8');

  // standard：需求、方案、任务派发和审查、验证、项目指南、交付。
  const standardStart = expectOk('start standard', 'task', 'start', 'demo', '--title', '订单导出');
  const standardId = standardStart.json?.message?.match(/需求已创建：([^\s]+)/)?.[1]
    ?? (await readdir(path.join(root, 'docs', 'design')))[0];
  const standardEntry = `docs/design/${standardId}/index.md`;
  await writeOutput(standardEntry, '# 订单导出\n需求范围、技术方案与验收标准已确认。\n');
  await completeNode('discovery', [standardEntry], standardId);
  expectOk('confirm discovery', 'task', 'confirm', 'discovery-approval', '--note', '范围与验收标准已确认', ...designArgs(standardId));
  await completeNode('design-and-plan', [standardEntry], standardId);
  expectOk('confirm plan', 'task', 'confirm', 'plan-approval', '--note', '方案与实施计划已确认', ...designArgs(standardId));
  expectOk('select standard execution', 'node', 'input', 'implementation', '--answers-json', '{"defaultExecution":"inline"}', ...designArgs(standardId));
  const standardTask = expectOk('add standard task', 'task', 'add', 'implementation', '--title', '订单导出实现', ...designArgs(standardId));
  const standardTaskId = standardTask.json?.message?.match(/任务已登记：([^\s]+)/)?.[1];
  const standardDispatch = expectOk('dispatch standard task', 'task', 'dispatch', standardTaskId, ...designArgs(standardId));
  const standardRunId = standardDispatch.json?.runId;
  const standardTaskView = run('task', 'show', standardTaskId, ...designArgs(standardId));
  if (!standardTaskView.json?.task?.resultFile || !standardRunId) failures.push('standard task 没有生成 resultFile/runId');
  await writeOutput(standardTaskView.json.task.resultFile, '# 订单导出实现结果\n实现完成，验证通过。\n');
  expectOk('submit standard task', 'task', 'submit', standardTaskId, '--status', 'succeeded', '--summary', '实现完成', '--run-id', standardRunId, ...designArgs(standardId));
  expectOk('review standard task', 'task', 'review', standardTaskId, '--pass', '--note', '通过', ...designArgs(standardId));
  await completeNode('review', [], standardId);
  expectOk('select standard verification', 'node', 'input', 'verification', '--answers-json', '{"validationMode":"manual"}', ...designArgs(standardId));
  await completeNode('verification', [`docs/design/${standardId}/evidence/verification.md`], standardId);
  expectOk('accept standard verification', 'node', 'input', 'verification-approval', '--answers-json', '{"decision":"accept"}', ...designArgs(standardId));
  expectOk('preview standard guide', 'guide', 'preview', '--target', 'README.md', '--content', '# 项目能力地图\n\n- [订单导出](capabilities/orders-export.md)\n', ...designArgs(standardId));
  expectOk('approve standard guide', 'task', 'confirm', 'guide-approval', '--note', '允许写入', ...designArgs(standardId));
  expectOk('apply standard guide', 'guide', 'apply', ...designArgs(standardId));
  await completeNode('delivery', [standardEntry], standardId);
  expectOk('confirm standard delivery', 'task', 'confirm', 'delivery-approval', '--note', '确认交付', ...designArgs(standardId));
  checkFlow('standard', 'task', 'check', ...designArgs(standardId));

  // front-end：文档、任务拆分/实现、code-check、验收和项目指南。
  const pageStart = expectOk('start front-end', 'task', 'start', 'orders-page', '--title', '订单列表页', '--flow', 'front-end');
  const pageId = pageStart.json?.message?.match(/需求已创建：([^\s]+)/)?.[1];
  if (!pageId) throw new Error(`front-end start 没有创建需求：${pageStart.text}`);
  const pageRef = `docs/design/${pageId}`;
  const pageEntry = `${pageRef}/index.md`;
  expectOk('select p1 resources', 'node', 'input', 'p1-discovery', '--answers-json', '{"resources":["none"]}', ...designArgs(pageId));
  await completeNode('p1-discovery', [], pageId);
  expectOk('confirm p1', 'task', 'confirm', 'p1-approval', '--note', '范围已确认', ...designArgs(pageId));
  expectOk('select p2 resources', 'node', 'input', 'p2-summary', '--answers-json', '{"resources":["none"]}', ...designArgs(pageId));
  await completeNode('p2-summary', [], pageId);
  expectOk('confirm p2', 'task', 'confirm', 'p2-approval', '--note', '技术要点已确认', ...designArgs(pageId));
  await writeOutput(pageEntry, '# 订单列表页技术文档\n需求、方案、任务拆分和验收清单。\n');
  await completeNode('p2-document', [pageEntry], pageId);

  const planTask = expectOk('register front-end task', 'task', 'add', 'p3-split', '--title', '订单列表页实现', '--mode', 'inline', ...designArgs(pageId));
  const planTaskId = planTask.json?.message?.match(/任务已登记：([^\s]+)/)?.[1];
  await completeNode('p3-split', [], pageId);
  expectOk('select front-end task resources', 'node', 'input', 'p4-implement', '--answers-json', '{"resources":["skill:test-driven-development"],"defaultExecution":"subagent"}', ...designArgs(pageId));
  const dispatched = expectOk('dispatch front-end task', 'task', 'dispatch', planTaskId, '--manual', ...designArgs(pageId));
  const pageRunId = dispatched.json?.runId;
  const taskView = run('task', 'show', planTaskId, ...designArgs(pageId));
  if (!taskView.json?.task?.resultFile || !pageRunId) failures.push('front-end task 没有生成 resultFile/runId');
  await writeOutput(taskView.json.task.resultFile, '# 订单列表页实现结果\n实现完成，验证通过。\n');
  expectOk('submit front-end task', 'task', 'submit', planTaskId, '--status', 'succeeded', '--summary', '实现完成', '--run-id', pageRunId, ...designArgs(pageId));
  expectOk('review front-end task', 'task', 'review', planTaskId, '--pass', '--note', '通过', ...designArgs(pageId));
  await completeNode('p5-review', [], pageId);
  expectOk('select front-end verification', 'node', 'input', 'p5-verify', '--answers-json', '{"validationMode":"manual","visualVerification":false}', ...designArgs(pageId));
  await completeNode('p5-verify', [`${pageRef}/evidence/p5-verify.md`], pageId);
  expectOk('accept front-end verification', 'node', 'input', 'p5-approval', '--answers-json', '{"decision":"accept"}', ...designArgs(pageId));
  expectOk('preview front-end guide', 'guide', 'preview', '--target', 'README.md', '--content', '# 项目能力地图\n\n- [订单列表](capabilities/orders-list.md)\n', ...designArgs(pageId));
  expectOk('approve front-end guide', 'task', 'confirm', 'p6-guide-approval', '--note', '允许写入', ...designArgs(pageId));
  expectOk('apply front-end guide', 'guide', 'apply', ...designArgs(pageId));
  expectOk('confirm front-end delivery', 'task', 'confirm', 'p6-delivery', '--note', '确认交付', ...designArgs(pageId));
  checkFlow('front-end', 'task', 'check', ...designArgs(pageId));
} catch (error) {
  failures.push(error instanceof Error ? error.message : String(error));
} finally {
  run('runtime', 'stop');
  await rm(root, { recursive: true, force: true });
}

if (failures.length) {
  console.log('\n失败步骤：');
  for (const item of failures) console.log(`- ${item}`);
  process.exitCode = 1;
} else {
  console.log('\nstandard 和 front-end 全流程均完成，task check 通过。');
}
