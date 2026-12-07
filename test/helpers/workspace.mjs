import { rm } from 'node:fs/promises';
import { stopRuntime } from '../../dist/runtime/index.js';

/**
 * 测试收尾：先停止该工作区的运行进程，再删除目录。
 * 只删目录会让运行进程继续驻留到空闲超时，机器上会堆积无人使用的进程。
 */
export async function cleanupWorkspace(root) {
  try { await stopRuntime(root); } catch { /* 进程已退出或端点不可达 */ }
  await rm(root, { recursive: true, force: true });
}
