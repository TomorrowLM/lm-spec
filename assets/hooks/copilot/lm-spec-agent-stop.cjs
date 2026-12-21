// managed-by-lm-spec: block Copilot turn completion while lm-spec tasks are unresolved.
const { spawnSync } = require('node:child_process');
const { existsSync, readFileSync } = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function writeDecision(value) {
  process.stdout.write(JSON.stringify(value));
}

function findSpecRoot(cwd) {
  let current = path.resolve(cwd);
  while (true) {
    if (existsSync(path.join(current, '.spec', 'config.yaml'))) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function findRegisteredProjectRoots() {
  const home = process.env.LM_SPEC_HOME || path.join(os.homedir(), '.lm-spec');
  const registryDirectory = path.join(home, 'active-task-projects');
  if (!existsSync(registryDirectory)) return [];

  const roots = [];
  for (const file of require('node:fs').readdirSync(registryDirectory)) {
    if (!file.endsWith('.json')) continue;
    let entry;
    try {
      entry = JSON.parse(readFileSync(path.join(registryDirectory, file), 'utf8'));
    } catch {
      throw new Error(`无法读取活动任务项目登记：${file}`);
    }
    if (!entry || typeof entry.root !== 'string') {
      throw new Error(`活动任务项目登记无效：${file}`);
    }
    const root = path.resolve(entry.root);
    if (existsSync(path.join(root, '.spec', 'config.yaml'))) roots.push(root);
  }
  return roots;
}

function block(reason) {
  writeDecision({ decision: 'block', reason });
}

let event;
try {
  event = JSON.parse(readFileSync(0, 'utf8'));
} catch {
  block('无法读取 Copilot Stop 事件，先核对当前 lm-spec 账本后再结束会话。');
  process.exit(0);
}

if (typeof event.cwd !== 'string' || !event.cwd) {
  block('Copilot Stop 事件缺少工作区路径，无法确认 lm-spec 任务状态；请先核对账本。');
  process.exit(0);
}

let projectRoots;
try {
  const roots = [findSpecRoot(event.cwd), ...findRegisteredProjectRoots()].filter(Boolean);
  projectRoots = [...new Set(roots)];
} catch (error) {
  block(`无法确认已登记项目的任务状态（${error.message}），先核对各项目账本后再结束会话。`);
  process.exit(0);
}

if (!projectRoots.length) {
  writeDecision({ decision: 'allow' });
  process.exit(0);
}

const cliPath = process.env.LM_SPEC_BIN;
if (!cliPath || !existsSync(cliPath)) {
  block('无法定位 lm-spec CLI，不能确认子任务是否结束。请检查 setup 安装的 hook 配置，再核对各任务账本。');
  process.exit(0);
}

const activeTasks = [];
for (const projectRoot of projectRoots) {
  const result = spawnSync(process.execPath, [cliPath, '--cwd', projectRoot, 'flow', 'active-tasks', '--json'], {
    encoding: 'utf8',
    timeout: 8000,
    windowsHide: true,
  });

  if (result.error || result.status !== 0) {
    block(`读取 lm-spec 项目 ${projectRoot} 的任务状态失败，先检查账本和 CLI 错误，再结束会话；不要重派状态未知的任务。`);
    process.exit(0);
  }

  let status;
  try {
    status = JSON.parse(result.stdout);
  } catch {
    block(`lm-spec 项目 ${projectRoot} 的活动任务命令未返回有效状态，先核对账本后再结束会话。`);
    process.exit(0);
  }
  if (Array.isArray(status.activeTasks)) activeTasks.push(...status.activeTasks);
}
if (!activeTasks.length) {
  writeDecision({ decision: 'allow' });
  process.exit(0);
}

const taskList = activeTasks.slice(0, 5).map(task => {
  const run = task.runId ? `（run ${task.runId}）` : '';
  const dispatch = task.dispatch === 'intent' ? '/dispatch-intent' : '';
  return `${task.designId}/${task.taskId}[${task.status}${dispatch}]${run}`;
}).join('、');
const remaining = activeTasks.length > 5 ? `，另有 ${activeTasks.length - 5} 项` : '';
const statuses = new Set(activeTasks.map(task => task.status));
const guidance = [];
const dispatchPending = activeTasks.some(task => task.dispatch === 'intent');
if (statuses.has('pending') && !dispatchPending) guidance.push('派发或执行 pending 任务');
if (dispatchPending) guidance.push('核实待确认启动状态，不要重复派发');
if (statuses.has('running')) {
  const runningDesign = activeTasks.find(task => task.status === 'running')?.designId;
  if (runningDesign) guidance.push(`等待运行任务变化：lm-spec flow wait --design ${runningDesign} --interval-ms 1000 --timeout-ms 30000`);
}
if (statuses.has('completed') || statuses.has('submitted')) guidance.push('检查结果文件并由主 Agent 执行 task review');
if (statuses.has('rework_requested')) guidance.push('按返工要求续接原任务会话并重新提交');
if (statuses.has('blocked') || statuses.has('failed') || statuses.has('unknown')) guidance.push('处理阻塞/失败/未知状态，必要时向用户说明所需决策');
block(`仍有 ${activeTasks.length} 项 lm-spec 任务未审查或未解决：${taskList}${remaining}。${guidance.join('；') || '继续按账本状态处理'}。所有任务完成 review 且不存在待确认启动记录后才能结束会话；不要因宿主状态未知而重派任务。`);
