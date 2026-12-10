import { createHash, randomUUID } from 'node:crypto';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { mkdir, open, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { applyOperation, createLedger } from '../controller/operations.js';
import { readLedger, writeLedger } from '../storage/ledger/index.js';
import type { FlowNode, Ledger, Operation } from '../storage/ledger/types.js';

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

import { inside, safeParent } from '../storage/paths.js';
import { acquireRuntimeLock, releaseRuntimeLock } from './lock.js';

import { endpointListening, runtimeEndpoint } from './transport.js';
export { endpointListening, runtimeEndpoint, requestRuntime, stopRuntime } from './transport.js';

interface Request { ledgerPath: string; operation: RuntimeOperation; }

export async function startRuntime(workspaceRoot: string, options: RuntimeOptions = {}): Promise<RuntimeHandle> {
  const root = await realpath(resolve(workspaceRoot));
  const endpoint = await runtimeEndpoint(root);
  const { lockPath, token } = await acquireRuntimeLock(root, endpoint);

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
  const shutdown = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (idleTimer) clearInterval(idleTimer);
    for (const socket of connections) socket.destroy();
    await new Promise<void>((resolvePromise, reject) => server.close(error =>
      error && (error as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolvePromise()));
    await queue;
    await releaseRuntimeLock(lockPath, token);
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
