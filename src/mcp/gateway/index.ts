import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { loadCatalog, type CatalogMcp, type ResourceCatalog } from '../../resources/catalog/index.js';
import { resolveCredentials } from '../credentials/index.js';
import { readLayered, type PlainObject } from '../../project/config/index.js';

/** 工具名分隔符：宿主看到的名字统一为 <server>__<tool>。 */
export const TOOL_SEPARATOR = '__';

interface UpstreamTool { name: string; description?: string; inputSchema?: unknown }

/** 一个被代理服务的运行时视图；懒初始化，失败不影响其他服务。 */
interface Upstream {
  entry: CatalogMcp;
  tools: UpstreamTool[] | null;
  error: string | null;
  child?: ChildProcessWithoutNullStreams;
  sessionId?: string;
  pending?: Map<number, (message: any) => void>;
  /** stdio 子进程与 http 会话各自独立的请求 id，避免互相干扰。 */
  nextId?: number;
  httpId?: number;
}

export interface GatewayOptions {
  root: string;
  /** 显式指定服务集合（--servers）；优先于项目配置与默认集合。 */
  servers?: string[];
  environment?: NodeJS.ProcessEnv;
}

/**
 * 决定启用哪些服务：
 * --servers 显式集合 > 项目合并 config 的 resources.mcps > catalog 中可代理的默认集合。
 * 内置服务（proxy=builtin）零前置条件，始终并入，除非显式集合排除。
 */
export async function resolveEnabledServers(options: GatewayOptions): Promise<{ names: string[]; source: 'flag' | 'project' | 'default'; catalog: ResourceCatalog }> {
  const catalog = await loadCatalog(options.root, options.environment);
  const proxyable = Object.values(catalog.mcps).filter(entry => entry.proxy);
  if (options.servers?.length) {
    for (const name of options.servers) {
      if (!catalog.mcps[name]) throw new Error(`服务 ${name} 未收录在资源清单 ${catalog.file}`);
      if (!catalog.mcps[name].proxy) throw new Error(`服务 ${name} 不支持网关代理：${catalog.mcps[name].note ?? '由宿主自行管理'}`);
    }
    return { names: [...new Set(options.servers)], source: 'flag', catalog };
  }
  let configured: string[] | null = null;
  try {
    const merged = await readLayered(options.root);
    const resources = (merged.config as unknown as PlainObject).resources as PlainObject | undefined;
    if (Array.isArray(resources?.mcps)) configured = resources!.mcps.filter((item): item is string => typeof item === 'string');
  } catch { /* 项目外或无配置：走默认集合 */ }
  const builtin = proxyable.filter(entry => entry.proxy === 'builtin').map(entry => entry.name);
  if (configured !== null) {
    const names = [...new Set([...configured.filter(name => catalog.mcps[name]?.proxy), ...builtin])];
    return { names, source: 'project', catalog };
  }
  return { names: proxyable.map(entry => entry.name), source: 'default', catalog };
}

/** stdio 上游：懒启动子进程，行分隔 JSON-RPC 转发。Windows 下 .cmd 需要 shell。 */
function ensureStdioChild(upstream: Upstream, values: Record<string, string>, environment: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  if (upstream.child && upstream.child.exitCode === null) return upstream.child;
  const entry = upstream.entry;
  const command = entry.command ?? (entry.config?.command as string) ?? 'npx';
  const args = entry.args ?? (Array.isArray(entry.config?.args) ? entry.config!.args as string[] : []);
  const needsShell = process.platform === 'win32' && (/\.(cmd|bat)$/i.test(command) || command === 'npx');
  const child = spawn(needsShell && !command.endsWith('.cmd') ? `${command}.cmd` : command, args, {
    env: { ...environment, ...values },
    stdio: ['pipe', 'pipe', 'pipe'],
    shell: needsShell,
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  upstream.child = child;
  upstream.pending = new Map();
  upstream.nextId = 0;
  let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk.toString();
    let index: number;
    while ((index = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      try {
        const message = JSON.parse(line);
        if (message.id !== undefined && upstream.pending?.has(message.id)) {
          upstream.pending.get(message.id)!(message);
          upstream.pending.delete(message.id);
        }
      } catch { /* 非 JSON 行是上游日志，忽略 */ }
    }
  });
  child.stderr.on('data', chunk => {
    // 上游日志走本进程 stderr，不污染 stdio 协议通道。
    process.stderr.write(`[${entry.name}] ${chunk.toString()}`);
  });
  child.on('exit', () => {
    upstream.tools = null;
    upstream.error = `服务 ${entry.name} 子进程已退出`;
    for (const resolve of upstream.pending?.values() ?? []) resolve({ error: { code: -32000, message: `服务 ${entry.name} 子进程已退出` } });
    upstream.pending?.clear();
    upstream.child = undefined;
  });
  return child;
}

function stdioRequest(upstream: Upstream, method: string, params: unknown, environment: NodeJS.ProcessEnv, values: Record<string, string>, timeoutMs = 60000): Promise<any> {
  const child = ensureStdioChild(upstream, values, environment);
  const id = ++upstream.nextId!;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      upstream.pending?.delete(id);
      reject(new Error(`服务 ${upstream.entry.name} 响应超时（${method}）`));
    }, timeoutMs);
    upstream.pending!.set(id, message => { clearTimeout(timer); resolve(message); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function stdioInitialize(upstream: Upstream, environment: NodeJS.ProcessEnv, values: Record<string, string>): Promise<void> {
  const response = await stdioRequest(upstream, 'initialize', {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'lm-spec-gateway', version: '0.1.0' },
  }, environment, values, 90000);
  if (response.error) throw new Error(response.error.message ?? 'initialize 失败');
  const child = upstream.child!;
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
}

/** http 上游：每次请求独立转发；会话 id 若服务端返回则沿用。 */
async function httpRequest(upstream: Upstream, body: unknown, values: Record<string, string>): Promise<any> {
  const entry = upstream.entry;
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  if (entry.authHeader && entry.credentials?.keys.length) headers[entry.authHeader] = values[entry.credentials.keys[0]] ?? '';
  if (upstream.sessionId) headers['mcp-session-id'] = upstream.sessionId;
  const response = await fetch(entry.url!, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const sessionId = response.headers.get('mcp-session-id');
  if (sessionId) upstream.sessionId = sessionId;
  const text = await response.text();
  if (!response.ok) {
    const hint = response.status === 401 || response.status === 403 ? `；请执行 lm-spec credentials login ${entry.name} 更新凭据` : '';
    throw new Error(`服务 ${entry.name} 返回 HTTP ${response.status}${hint}：${text.slice(0, 300)}`);
  }
  if (!text.trim()) return {};
  const dataLine = text.split('\n').find(line => line.startsWith('data:'));
  return JSON.parse(dataLine ? dataLine.slice(5) : text);
}

async function httpInitialize(upstream: Upstream, values: Record<string, string>): Promise<void> {
  const response = await httpRequest(upstream, {
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'lm-spec-gateway', version: '0.1.0' } },
  }, values);
  if (response.error) throw new Error(response.error.message ?? 'initialize 失败');
  await httpRequest(upstream, { jsonrpc: '2.0', method: 'notifications/initialized' }, values).catch(() => undefined);
}

/** 内置 lm-swagger：进程内直接引用工具表与分发函数，无子进程。 */
async function builtinModule(): Promise<{ tools: UpstreamTool[]; dispatch: (request: any) => Promise<any> }> {
  const core = await import('../servers/lm-swagger/core/index.js');
  return { tools: core.tools as unknown as UpstreamTool[], dispatch: core.dispatchTool };
}

/** 确保上游已初始化并拿到工具表；凭据缺失时记录明确错误但保留服务可见性。 */
async function ensureUpstream(upstream: Upstream, environment: NodeJS.ProcessEnv): Promise<void> {
  if (upstream.tools) return;
  upstream.error = null;
  const entry = upstream.entry;
  const { values, missing } = await resolveCredentials(entry, environment);
  if (missing.length) {
    upstream.error = `服务 ${entry.name} 缺少凭据 ${missing.join('、')}；请执行 lm-spec credentials login ${entry.name}`;
    upstream.tools = [];
    return;
  }
  try {
    if (entry.proxy === 'builtin') {
      const module = await builtinModule();
      upstream.tools = module.tools;
      return;
    }
    if (entry.proxy === 'stdio') {
      await stdioInitialize(upstream, environment, values);
      const response = await stdioRequest(upstream, 'tools/list', {}, environment, values);
      if (response.error) throw new Error(response.error.message);
      upstream.tools = response.result?.tools ?? [];
      return;
    }
    if (entry.proxy === 'http') {
      await httpInitialize(upstream, values);
      const response = await httpRequest(upstream, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, values);
      if (response.error) throw new Error(response.error.message);
      upstream.tools = response.result?.tools ?? [];
      return;
    }
    upstream.error = `服务 ${entry.name} 不支持代理`;
    upstream.tools = [];
  } catch (error) {
    upstream.error = `服务 ${entry.name} 初始化失败：${(error as Error).message}`;
    upstream.tools = [];
  }
}

/** 前缀解析：带前缀直接定位；裸名在所有已启用服务中唯一命中时容错路由。 */
export function routeToolName(name: string, upstreams: Map<string, Upstream>): { server: string; tool: string } | { error: string } {
  const separator = name.indexOf(TOOL_SEPARATOR);
  if (separator > 0) {
    const server = name.slice(0, separator);
    const tool = name.slice(separator + TOOL_SEPARATOR.length);
    if (!upstreams.has(server)) {
      const known = [...upstreams.keys()].join('、');
      return { error: `服务 ${server} 未在当前网关启用。已启用：${known}。内置服务可在项目 config.yaml 的 resources.mcps 加入后重建缓存并重启网关` };
    }
    return { server, tool };
  }
  const hits: string[] = [];
  for (const [server, upstream] of upstreams) {
    if (upstream.tools?.some(tool => tool.name === name)) hits.push(server);
  }
  if (hits.length === 1) return { server: hits[0], tool: name };
  if (hits.length > 1) return { error: `工具名 ${name} 在多个服务中存在：${hits.map(server => `${server}${TOOL_SEPARATOR}${name}`).join('、')}，请用带前缀的全名` };
  const known = [...upstreams.keys()].join('、');
  return { error: `找不到工具 ${name}。已启用服务：${known}；工具名为 服务名${TOOL_SEPARATOR}工具名。若服务未启用，请在项目 config.yaml 的 resources.mcps 中加入（内置服务零前置条件），重建缓存后重启网关` };
}

/**
 * 启动聚合网关（stdio 对宿主）。所有启用的服务在 initialize 后预热一次拿工具表；
 * 单个服务失败只影响自身，调用时返回明确错误。子进程随网关退出。
 */
export async function startGateway(options: GatewayOptions): Promise<void> {
  const environment = options.environment ?? process.env;
  const { names, source, catalog } = await resolveEnabledServers(options);
  const upstreams = new Map<string, Upstream>();
  for (const name of names) upstreams.set(name, { entry: catalog.mcps[name], tools: null, error: null });

  const server = new Server(
    { name: 'lm-spec', version: '0.1.0' },
    { capabilities: { tools: {}, logging: {} }, instructions: buildInstructions(names, source) },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools: UpstreamTool[] = [];
    for (const [name, upstream] of upstreams) {
      await ensureUpstream(upstream, environment);
      for (const tool of upstream.tools ?? []) {
        tools.push({
          ...tool,
          name: `${name}${TOOL_SEPARATOR}${tool.name}`,
          description: `[${name}] ${tool.description ?? ''}${upstream.error ? `（当前不可用：${upstream.error}）` : ''}`.trim(),
        });
      }
      // 凭据缺失或初始化失败时补一个占位工具，让模型能看到该服务与修复方式。
      if (upstream.error && !(upstream.tools ?? []).length) {
        tools.push({
          name: `${name}${TOOL_SEPARATOR}status`,
          description: `[${name}] 服务当前不可用：${upstream.error}。调用本工具可重试初始化。`,
          inputSchema: { type: 'object', properties: {} },
        });
      }
    }
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async request => {
    const routed = routeToolName(request.params.name, upstreams);
    if ('error' in routed) return { content: [{ type: 'text', text: routed.error }], isError: true };
    const upstream = upstreams.get(routed.server)!;
    if (routed.tool === 'status' && upstream.error) {
      upstream.tools = null;
      await ensureUpstream(upstream, environment);
      return { content: [{ type: 'text', text: upstream.error ?? `服务 ${routed.server} 已就绪，请重新 tools/list` }], isError: Boolean(upstream.error) };
    }
    await ensureUpstream(upstream, environment);
    if (upstream.error) return { content: [{ type: 'text', text: upstream.error }], isError: true };
    const { values } = await resolveCredentials(upstream.entry, environment);
    try {
      if (upstream.entry.proxy === 'builtin') {
        const module = await builtinModule();
        const result = await module.dispatch({ params: { name: routed.tool, arguments: request.params.arguments } });
        return result ?? { content: [{ type: 'text', text: `内置服务 ${routed.server} 不认识工具 ${routed.tool}` }], isError: true };
      }
      if (upstream.entry.proxy === 'stdio') {
        const response = await stdioRequest(upstream, 'tools/call', { name: routed.tool, arguments: request.params.arguments }, environment, values, 180000);
        if (response.error) return { content: [{ type: 'text', text: response.error.message }], isError: true };
        return response.result;
      }
      upstream.httpId = (upstream.httpId ?? 2) + 1;
      const response = await httpRequest(upstream, { jsonrpc: '2.0', id: upstream.httpId, method: 'tools/call', params: { name: routed.tool, arguments: request.params.arguments } }, values);
      if (response.error) return { content: [{ type: 'text', text: response.error.message }], isError: true };
      return response.result;
    } catch (error) {
      return { content: [{ type: 'text', text: (error as Error).message }], isError: true };
    }
  });

  const cleanup = (): void => {
    for (const upstream of upstreams.values()) {
      try { upstream.child?.kill(); } catch { /* 已退出 */ }
    }
  };
  process.once('SIGINT', () => { cleanup(); process.exit(0); });
  process.once('SIGTERM', () => { cleanup(); process.exit(0); });
  process.once('exit', cleanup);

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

function buildInstructions(names: string[], source: string): string {
  const scope = source === 'project' ? '按项目合并配置的 resources.mcps' : source === 'flag' ? '按 --servers 显式指定' : '项目外默认集合';
  return [
    `lm-spec 聚合 MCP 网关（${scope}）。工具名统一为 服务名${TOOL_SEPARATOR}工具名。`,
    `当前服务：${names.join('、')}。`,
    `其他技能文档提到的 MCP 工具一律经本网关调用：如技能说 lm-swagger 的 get_swagger_mcp，实际调 lm-swagger${TOOL_SEPARATOR}get_swagger_mcp。`,
    `凭据缺失的服务会保留 status 工具并说明修复命令（lm-spec credentials login <服务>）。`,
    `magpie、node_repl 等宿主自管服务不经本网关代理，仍按宿主原配置使用。`,
  ].join('\n');
}
