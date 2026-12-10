import { createHash, randomUUID } from 'node:crypto';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { applyOperation, createLedger, readLedger, writeLedger, type FlowNode, type Ledger, type Operation } from '../ledger/index.js';

export type RuntimeOperation = Operation
  | { type: 'initialize'; designId?: string; changeId?: string; flow: string; nodes: FlowNode[]; level?: string; mergedApprovals?: string[]; mergeWindow?: string[]; title?: string }
  | { type: 'stop' };
export interface RuntimeHandle {
  /** 幂等关闭：停止监听、断开连接、等待排队请求，并在锁仍属于本进程时释放锁。 */
  close(): Promise<void>;
}

export interface RuntimeOptions {
  /**
   * 连续无请求达到该毫秒数后自行关闭；0 表示常驻。
   * 运行进程由 CLI 按需拉起，若不自退就会在机器上留下无人使用的常驻进程。
   */
  idleTimeoutMs?: number;
  /** 空闲自退时触发，供常驻入口在关闭后结束进程。 */
  onIdleShutdown?: () => void;
}

/** 默认空闲退出时间；可用 LM_SPEC_RUNTIME_IDLE_MS 覆盖，0 表示常驻。 */
export const DEFAULT_RUNTIME_IDLE_MS = 900_000;

export function runtimeIdleTimeout(environment: NodeJS.ProcessEnv = process.env): number {
  const raw = environment.LM_SPEC_RUNTIME_IDLE_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_RUNTIME_IDLE_MS;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : DEFAULT_RUNTIME_IDLE_MS;
}

function inside(root: string, value: string): string {
  const target = resolve(root, value);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) throw new Error('路径超出工作区范围');
  return target;
}

async function safeParent(root: string, target: string): Promise<void> {
  let existing = dirname(target);
  for (;;) {
    try { const real = await realpath(existing); inside(root, join(real, '__path_check__')); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(existing);
      if (parent === existing) throw new Error('无法在工作区内定位父目录');
      existing = parent;
    }
  }
  await mkdir(dirname(target), { recursive: true });
  const real = await realpath(dirname(target));
  inside(root, join(real, '__path_check__'));
}

/** 端点由工作区路径派生，进程退出时由内核释放，因此“能否连上”才是运行进程存活的权威信号。 */
export function endpointListening(endpoint: string, timeoutMs = 1000): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    const socket = createConnection(endpoint);
    const settle = (value: boolean): void => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => settle(true));
    socket.once('timeout', () => settle(false));
    socket.once('error', () => settle(false));
  });
}

export async function runtimeEndpoint(workspaceRoot: string): Promise<string> {
  const root = await realpath(resolve(workspaceRoot));
  const canonical = process.platform === 'win32' ? root.toLowerCase() : root;
  const digest = createHash('sha256').update(canonical).digest('hex').slice(0, 32);
  return process.platform === 'win32' ? `\\\\.\\pipe\\lm-spec-${digest}` : join(tmpdir(), `lm-spec-${process.getuid?.() ?? 'user'}-${digest}.sock`);
}

interface Request { ledgerPath: string; operation: RuntimeOperation; }

export async function startRuntime(workspaceRoot: string, options: RuntimeOptions = {}): Promise<RuntimeHandle> {
  const root = await realpath(resolve(workspaceRoot));
  const endpoint = await runtimeEndpoint(root);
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

  let queue: Promise<unknown> = Promise.resolve();
  const connections = new Set<Socket>();
  let lastActivity = Date.now();
  const server: Server = createServer(socket => {
    connections.add(socket);
    lastActivity = Date.now();
    socket.on('close', () => { connections.delete(socket); lastActivity = Date.now(); });
    socket.setEncoding('utf8');
    let data = ''; let handled = false;
    socket.on('error', () => {});
    socket.on('data', chunk => {
      if (handled) return;
      data += chunk;
      if (data.length > 1024 * 1024) { handled = true; socket.end(JSON.stringify({ ok: false, error: 'Request too large' }) + '\n'); return; }
      const newline = data.indexOf('\n');
      if (newline < 0) return;
      handled = true;
      const work = async (): Promise<Ledger> => {
        const request = JSON.parse(data.slice(0, newline)) as Request;
        if (!request || typeof request.ledgerPath !== 'string' || !request.operation || typeof request.operation.type !== 'string') throw new Error('运行进程请求格式无效');
        if (request.operation.type === 'stop') {
          // 先回应再关闭，调用方才能确认停止已受理。
          setTimeout(() => void shutdown().catch(() => {}), 0);
          return { schemaVersion: 1, revision: 0, designId: '', flow: '', nodes: [], tasks: [] };
        }
        const ledgerPath = inside(root, request.ledgerPath);
        await safeParent(root, ledgerPath);
        if (request.operation.type === 'initialize') {
          const ledger = createLedger(request.operation.designId ?? request.operation.changeId ?? '', request.operation.flow, request.operation.nodes, request.operation.level, {
            mergedApprovals: request.operation.mergedApprovals, mergeWindow: request.operation.mergeWindow, title: request.operation.title,
          });
          await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
          return ledger;
        }
        const resolvedLedger = await realpath(ledgerPath); inside(root, resolvedLedger);
        const current = await readLedger(resolvedLedger);
        const updated = await applyOperation(current, request.operation, root);
        if (request.operation.type !== 'status') await writeLedger(resolvedLedger, updated);
        return updated;
      };
      const result = queue.then(work);
      queue = result.catch(() => {});
      void result.then(value => socket.end(JSON.stringify({ ok: true, value }) + '\n'))
        .catch(error => socket.end(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }) + '\n'));
    });
  });

  try {
    await new Promise<void>((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(endpoint, () => { server.removeListener('error', reject); resolvePromise(); });
    });
  } catch (error) {
    await rm(lockPath, { force: true });
    throw error;
  }

  const idleTimeoutMs = options.idleTimeoutMs ?? runtimeIdleTimeout();
  let closed = false;
  let idleTimer: NodeJS.Timeout | undefined;
  const releaseLock = async (): Promise<void> => {
    // 锁已易主或文件缺失时不做处理，避免误删他人锁文件；关闭流程本身不因此失败。
    try {
      const lockValue = JSON.parse(await readFile(lockPath, 'utf8')) as { token?: string };
      if (lockValue.token === token) await rm(lockPath, { force: true });
    } catch { /* 忽略：锁不存在或不可读 */ }
  };
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearInterval(idleTimer);
    for (const socket of connections) socket.destroy();
    await new Promise<void>((resolvePromise, reject) => server.close(error =>
      error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolvePromise()));
    await queue;
    await releaseLock();
  };
  if (idleTimeoutMs > 0) {
    idleTimer = setInterval(() => {
      if (closed) return;
      // 有请求正在处理时顺延，避免把在途请求切断。
      if (connections.size > 0) { lastActivity = Date.now(); return; }
      if (Date.now() - lastActivity < idleTimeoutMs) return;
      void (async () => {
        await shutdown();
        options.onIdleShutdown?.();
      })().catch(() => {});
    }, Math.min(idleTimeoutMs, 1000));
    idleTimer.unref();
  }

  return {
    close: shutdown,
  };
}

export async function requestRuntime(workspaceRoot: string, ledgerPath: string, operation: RuntimeOperation): Promise<Ledger> {
  const endpoint = await runtimeEndpoint(workspaceRoot);
  return new Promise((resolvePromise, reject) => {
    const socket = createConnection(endpoint);
    socket.setEncoding('utf8'); socket.setTimeout(30000);
    let data = '';
    socket.on('connect', () => socket.write(JSON.stringify({ ledgerPath, operation }) + '\n'));
    socket.on('timeout', () => socket.destroy(new Error('运行进程请求超时')));
    socket.on('error', reject);
    socket.on('data', chunk => {
      data += chunk;
      if (data.length > 8 * 1024 * 1024) { socket.destroy(new Error('运行进程响应过大')); return; }
      const newline = data.indexOf('\n'); if (newline < 0) return;
      try {
        const response = JSON.parse(data.slice(0, newline)) as { ok: boolean; value?: Ledger; error?: string };
        if (response.ok && response.value) resolvePromise(response.value);
        else reject(new Error(response.error || 'Runtime operation failed'));
      } catch (error) { reject(error); }
      socket.end();
    });
    socket.on('end', () => { if (!data.includes('\n')) reject(new Error('运行进程返回不完整响应')); });
  });
}

/**
 * 请求工作区运行进程停止；没有进程在监听时返回 false。
 * 用于收尾或工作区即将移除时释放常驻进程，避免留下无人使用的进程。
 */
export async function stopRuntime(workspaceRoot: string): Promise<boolean> {
  const endpoint = await runtimeEndpoint(workspaceRoot);
  if (!(await endpointListening(endpoint, 500))) return false;
  await requestRuntime(workspaceRoot, '.spec/runtime.lock', { type: 'stop' });
  return true;
}
