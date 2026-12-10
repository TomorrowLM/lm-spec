import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import path from 'node:path';
import { packageRoot } from '../project/config/index.js';
import { endpointListening, requestRuntime, runtimeEndpoint, type RuntimeOperation } from './index.js';
import type { Ledger } from '../storage/ledger/types.js';

const SERVER_ENTRY = path.join(packageRoot, 'dist', 'runtime', 'server.js');

async function reachable(root: string): Promise<boolean> {
  return endpointListening(await runtimeEndpoint(root), 500);
}

async function spawnRuntime(root: string): Promise<void> {
  const child = spawn(process.execPath, [SERVER_ENTRY, root], { detached: true, stdio: 'ignore', windowsHide: true });
  child.on('error', () => {});
  child.unref();
  for (let attempt = 0; attempt < 40; attempt++) {
    await delay(100);
    if (await reachable(root)) return;
  }
  throw new Error(`运行进程未能就绪：${await runtimeEndpoint(root)}\n可执行 lm-spec runtime 前台启动以查看错误输出。`);
}

/** 按需启动工作区运行进程；已存在时直接复用，不重复启动。 */
export async function ensureRuntime(root: string): Promise<void> {
  if (await reachable(root)) return;
  await spawnRuntime(root);
}

export async function runOperation(root: string, ledgerRelativePath: string, operation: RuntimeOperation): Promise<Ledger> {
  await ensureRuntime(root);
  return requestRuntime(root, ledgerRelativePath, operation);
}
