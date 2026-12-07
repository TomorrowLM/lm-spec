import { runtimeIdleTimeout, startRuntime } from './index.js';

const workspace = process.argv[2];
if (!workspace) throw new Error('缺少工作区路径');

// 按需拉起的运行进程在连续空闲后自退，避免机器上堆积无人使用的常驻进程。
// 前台 `lm-spec runtime` 传 0 保持常驻，便于观察日志。
const idleTimeoutMs = process.argv[3] === undefined ? runtimeIdleTimeout() : Number(process.argv[3]);
const runtime = await startRuntime(workspace, {
  idleTimeoutMs: Number.isFinite(idleTimeoutMs) && idleTimeoutMs >= 0 ? idleTimeoutMs : 0,
  onIdleShutdown: () => process.exit(0),
});
console.log(JSON.stringify({ pid: process.pid, workspace, idleTimeoutMs }));

async function stop(): Promise<void> {
  await runtime.close();
  process.exit(0);
}
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
process.once('SIGHUP', () => void stop());
