import { randomUUID } from 'node:crypto';
import { open, readFile, rename, rm } from 'node:fs/promises';
import { inside, safeParent } from '../storage/paths.js';
import { endpointListening } from './transport.js';

export async function acquireRuntimeLock(root: string, endpoint: string): Promise<{ lockPath: string; token: string }> {
  const lockPath = inside(root, '.spec/runtime.lock');
  await safeParent(root, lockPath);
  const token = randomUUID();
  const writeLock = async (reclaimed: boolean): Promise<void> => {
    const handle = await open(lockPath, 'wx');
    await handle.writeFile(JSON.stringify({ pid: process.pid, token, startedAt: new Date().toISOString(), ...(reclaimed ? { reclaimed: true } : {}) }), 'utf8');
    await handle.close();
  };
  try {
    await writeLock(false);
  } catch (error: any) {
    if (error?.code !== 'EEXIST') throw error;
    if (await endpointListening(endpoint)) throw new Error('该工作区已有运行进程在监听；请复用现有进程，不要重复启动');
    // 没有监听者说明上一次运行进程已退出，lock 是残留文件。用 rename 原子抢占回收权，
    // 保证并发启动时只有一个进程负责清理并接管。
    try { await rename(lockPath, `${lockPath}.${token}.stale`); }
    catch (claimError: any) {
      if (claimError?.code === 'ENOENT') throw new Error('运行进程正被其他命令接管，请稍后重试');
      throw claimError;
    }
    await rm(`${lockPath}.${token}.stale`, { force: true });
    // Unix socket 文件不会随进程退出消失，需一并清理才能真正重新 listen。
    if (process.platform !== 'win32') await rm(endpoint, { force: true });
    try { await writeLock(true); }
    catch (retryError: any) {
      if (retryError?.code === 'EEXIST') throw new Error('运行进程 lock 竞争失败，请重试');
      throw retryError;
    }
  }

  return { lockPath, token };
}

export async function releaseRuntimeLock(lockPath: string, token: string): Promise<void> {
    // 锁已易主或文件缺失时不做处理，避免误删他人锁文件；关闭流程本身不因此失败。
    try {
      const lockValue = JSON.parse(await readFile(lockPath, 'utf8')) as { token?: string };
      if (lockValue.token === token) await rm(lockPath, { force: true });
    } catch { /* 忽略：锁不存在或不可读 */ }
}
