import { createServer } from 'node:http';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { collectWorkbenchState } from './state.js';

const dashboardFile = fileURLToPath(new URL('../../../assets/doctor/dashboard.html', import.meta.url));

/** 启动仅监听回环地址的 Doctor 工作台；状态通过 HTTP 轮询实时读取。 */
export async function startDoctorWorkbench(doctor: unknown, openBrowser = false): Promise<{ url: string; close: () => Promise<void> }> {
  const html = await readFile(dashboardFile);
  const server = createServer(async (request, response) => {
    const address = request.socket.remoteAddress;
    if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') {
      response.writeHead(403).end('Forbidden');
      return;
    }
    if (request.method !== 'GET') { response.writeHead(405).end('Method Not Allowed'); return; }
    if (request.url === '/' || request.url === '/index.html') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(html);
      return;
    }
    if (request.url === '/api/state') {
      try {
        const state = await collectWorkbenchState();
        response.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          .end(JSON.stringify({ ...state, doctor }));
      } catch (error) {
        response.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          .end(JSON.stringify({ error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    response.writeHead(404).end('Not Found');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法取得 Doctor 工作台地址');
  const url = `http://127.0.0.1:${address.port}/`;
  if (openBrowser && process.platform === 'win32') {
    await new Promise<void>(resolve => execFile('rundll32.exe', ['url.dll,FileProtocolHandler', url], () => resolve()));
  }
  return {
    url,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

