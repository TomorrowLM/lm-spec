import { createHash } from 'node:crypto';
import { createConnection } from 'node:net';
import { realpath } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { Ledger } from '../storage/ledger/types.js';
import type { RuntimeOperation } from './index.js';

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
