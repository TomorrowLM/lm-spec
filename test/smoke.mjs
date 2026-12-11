// 手动端到端冒烟：node test/smoke.mjs（不属于自动化断言）
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';

const bin = path.resolve('bin/lm-spec.js');
const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-smoke-'));

// 阶段一：从零初始化（预先放一个必须保留的 AGENTS.md）
await writeFile(path.join(root, 'AGENTS.md'), '原有规则\n');
run('init', '--preview', '--flows', 'standard,front-end', '--default-flow', 'standard', '--features-mode', 'module', '--docs-root', 'docs', '--skills', 'brainstorming', '--mcps', 'lm-swagger');
run('init', '--flows', 'standard,front-end', '--default-flow', 'standard', '--features-mode', 'module', '--docs-root', 'docs', '--skills', 'brainstorming', '--mcps', 'lm-swagger');
console.log('AGENTS.md 保留:', await readFile(path.join(root, 'AGENTS.md'), 'utf8'));
console.log('config.yaml:\n' + await readFile(path.join(root, '.spec', 'config.yaml'), 'utf8'));
console.log('user.yaml:\n' + await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'));
run('update', 'template', '--preview');
run('update', 'template', '--flow', 'front-end');
console.log('user.yaml after sync:\n' + await readFile(path.join(root, '.spec', 'user.yaml'), 'utf8'));
run('update', 'template', '--flow', 'not-enabled');

function run(...args) {
  const result = spawnSync(process.execPath, [bin, '--cwd', root, ...args], { encoding: 'utf8' });
  console.log(`\n$ lm-spec ${args.join(' ')}\n[exit ${result.status}]\n${result.stdout.trim()}${result.stderr.trim() ? `\n--stderr--\n${result.stderr.trim()}` : ''}`);
  return result;
}

// 阶段二：在初始化结果上跑需求生命周期
run('doctor');
run('task', 'start', 'order-export', '--title', '订单导出');
run('task', 'status');
run('task', 'next');
run('task', 'add', 'design-and-plan', '--title', '方案与计划');
run('task', 'confirm', 'discovery-approval', '--note', '范围已确认');
run('task', 'status');
run('feature', 'preview', '--module', 'orders', '--content', '# 订单\n');
run('task', 'check');

// 完整生命周期：建任务 → 内联派发 → 写结果 → submit → review
const ledgerFile = path.join(root, 'docs', 'design');
const changeId = (await readdir(ledgerFile))[0];
const changeRef = path.join('docs', 'design', changeId);
run('task', 'add', 'discovery', '--title', '需求调研');
run('task', 'dispatch', 'task-0001', '--manual', '--change', changeId);
await writeFile(path.join(root, changeRef, 'results', 'task-0001.md'), '# 调研结果\n已确认导出范围\n');
await writeFile(path.join(root, changeRef, 'index.md'), '# 订单导出\n目标与验收标准\n', 'utf8');
run('task', 'submit', 'task-0001', '--status', 'succeeded', '--summary', '已产出调研结论', '--change', changeId);
run('task', 'review', 'task-0001', '--pass', '--note', '结论与结果文件一致', '--change', changeId);
run('task', 'confirm', 'discovery-approval', '--note', '范围确认', '--change', changeId);
run('task', 'status', '--change', changeId);
run('task', 'check', '--change', changeId);
console.log('\nledger:', (await readFile(path.join(root, changeRef, 'tasks.json'), 'utf8')).slice(0, 600));

// 阶段三：返工迭代（同任务 ID，attempt 递增，保留历史）
run('task', 'add', 'design-and-plan', '--title', '技术方案', '--depends-on', 'task-0001');
run('task', 'dispatch', 'task-0002', '--manual', '--change', changeId);
await writeFile(path.join(root, changeRef, 'results', 'task-0002.md'), '# 方案 v1\n缺少权限口径\n');
await writeFile(path.join(root, changeRef, 'spec', 'implementation-plan.md'), '# 实施计划\n- task-0002 方案\n');
run('task', 'submit', 'task-0002', '--status', 'succeeded', '--summary', '方案已产出', '--change', changeId);
run('task', 'review', 'task-0002', '--rework', '--note', '未覆盖导出权限口径，需补充字段与鉴权说明', '--change', changeId);
run('task', 'rework', 'task-0002', '--change', changeId);
run('task', 'status', '--change', changeId);
run('task', 'show', 'task-0002', '--change', changeId);
console.log('\nreworks 目录:', await readdir(path.join(root, changeRef, 'reworks')).catch(() => '（无）'));

// 阶段四：第二次迭代先缺结果文件 → blocked → resume → 补齐后 submit
run('task', 'submit', 'task-0002', '--status', 'succeeded', '--summary', '结果文件还没写', '--change', changeId);
run('task', 'status', '--change', changeId);
run('task', 'resume', 'task-0002', '--note', '已确认迭代记录，开始补写结果', '--change', changeId);
await writeFile(path.join(root, changeRef, 'results', 'task-0002-iter2.md'), '# 方案 v2\n已补充导出权限口径与字段鉴权\n');
run('task', 'submit', 'task-0002', '--status', 'succeeded', '--summary', 'v2 已补充权限口径', '--change', changeId);
run('task', 'review', 'task-0002', '--pass', '--note', 'v2 覆盖权限口径，通过', '--change', changeId);
run('task', 'status', '--change', changeId);
run('task', 'check', '--change', changeId);
const finalLedger = JSON.parse(await readFile(path.join(root, changeRef, 'tasks.json'), 'utf8'));
const reworkTask = finalLedger.tasks.find(task => task.id === 'task-0002');
console.log('\n迭代历史:', JSON.stringify(reworkTask.iterations.map(item => ({
  attempt: item.attempt,
  result: item.resultFile.split('/').pop(),
  verdict: item.verdict?.status ?? null,
  rework: item.reworkFile ? item.reworkFile.split('/').pop() : null,
})), null, 2));

// 阶段五：页面流程模板（含 flow 变量解析、prerequisites 与 check/doc 节点）
run('task', 'start', 'orders-page', '--title', '订单列表页', '--flow', 'front-end');
const pageChange = (await readdir(path.join(root, 'docs', 'design'))).find(name => name.includes('orders-page'));
run('task', 'status', '--change', pageChange);
run('task', 'next', '--change', pageChange);
run('node', 'complete', 'p1-discovery', '--change', pageChange);
run('task', 'confirm', 'p1-approval', '--note', '需求范围确认', '--change', pageChange);
run('node', 'complete', 'p2-summary', '--change', pageChange);
run('task', 'confirm', 'p2-approval', '--note', '技术要点确认', '--change', pageChange);
await mkdir(path.join(root, 'docs', 'design', pageChange), { recursive: true });
await writeFile(path.join(root, 'docs', 'design', pageChange, 'index.md'), '# 订单列表页技术文档\n');
run('node', 'complete', 'p2-document', '--change', pageChange);
run('task', 'add', 'p3-split', '--title', '页面实现拆分', '--mode', 'inline', '--change', pageChange);
run('task', 'list', '--change', pageChange);

// 收尾：停止运行进程并移除临时工作区，避免留下常驻进程。
run('runtime', 'stop');
await rm(root, { recursive: true, force: true });

