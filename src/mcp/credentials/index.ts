import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { parse, stringify } from 'yaml';
import type { CatalogMcp, ResourceCatalog } from '../../resources/catalog/index.js';

/** 用户级凭据目录：全项目共用，不进 Git；测试用 LM_SPEC_HOME 重定向。 */
export function credentialsHome(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.LM_SPEC_HOME || path.join(homedir(), '.lm-spec');
}

export function credentialsFile(environment: NodeJS.ProcessEnv = process.env): string {
  return path.join(credentialsHome(environment), 'credentials.yaml');
}

export type CredentialValues = Record<string, string>;

/** 读取凭据文件；不存在时返回空对象。值只按键名组织，不做任何日志输出。 */
export async function readCredentials(environment: NodeJS.ProcessEnv = process.env): Promise<Record<string, CredentialValues>> {
  let raw: string;
  try { raw = await readFile(credentialsFile(environment), 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
    throw error;
  }
  const document = parse(raw);
  if (document === null || document === undefined) return {};
  if (typeof document !== 'object' || Array.isArray(document)) throw new Error(`凭据文件 ${credentialsFile(environment)} 顶层必须是按服务名组织的对象`);
  const result: Record<string, CredentialValues> = {};
  for (const [server, entry] of Object.entries(document as Record<string, unknown>)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new Error(`凭据文件中服务 ${server} 的值必须是键值对象`);
    const values: CredentialValues = {};
    for (const [key, value] of Object.entries(entry as Record<string, unknown>)) {
      if (typeof value !== 'string' || !value) throw new Error(`凭据文件中 ${server}.${key} 必须是非空字符串`);
      values[key] = value;
    }
    result[server] = values;
  }
  return result;
}

/** 合并写入一个服务的凭据；其他服务与无关键保留。文件含敏感值，仅本人可读目录。 */
export async function writeServerCredentials(server: string, values: CredentialValues, environment: NodeJS.ProcessEnv = process.env): Promise<string> {
  const current = await readCredentials(environment);
  current[server] = { ...(current[server] ?? {}), ...values };
  const file = credentialsFile(environment);
  await mkdir(path.dirname(file), { recursive: true });
  const header = '# lm-spec 用户级凭据：全项目共用，不进 Git，不要提交或分享本文件。\n';
  await writeFile(file, header + stringify(current, { lineWidth: 0 }), { encoding: 'utf8', mode: 0o600 });
  return file;
}

/**
 * 解析一个服务当前可用的凭据：凭据文件优先，网关进程环境变量兜底。
 * 返回缺失的键名列表；调用方决定是报错还是提示 login。
 */
export async function resolveCredentials(
  entry: CatalogMcp,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ values: CredentialValues; missing: string[] }> {
  const required = entry.credentials?.keys ?? [];
  if (!required.length) return { values: {}, missing: [] };
  const stored = (await readCredentials(environment))[entry.name] ?? {};
  const values: CredentialValues = {};
  const missing: string[] = [];
  for (const key of required) {
    const value = stored[key] || environment[key];
    if (value) values[key] = value;
    else missing.push(key);
  }
  return { values, missing };
}

export interface CredentialStatus {
  name: string;
  requiredKeys: string[];
  /** 每个键的来源：file / env / missing；不输出值。 */
  keys: { key: string; source: 'file' | 'env' | 'missing' }[];
  ready: boolean;
}

/** 列出服务凭据就绪状态；只报告键名与来源，绝不回显值。 */
export async function credentialStatuses(catalog: ResourceCatalog, environment: NodeJS.ProcessEnv = process.env): Promise<CredentialStatus[]> {
  const stored = await readCredentials(environment);
  const statuses: CredentialStatus[] = [];
  for (const entry of Object.values(catalog.mcps)) {
    const required = entry.credentials?.keys ?? [];
    if (!required.length) continue;
    const keys = required.map(key => ({
      key,
      source: stored[entry.name]?.[key] ? 'file' as const : environment[key] ? 'env' as const : 'missing' as const,
    }));
    statuses.push({ name: entry.name, requiredKeys: required, keys, ready: keys.every(item => item.source !== 'missing') });
  }
  return statuses;
}

/** 单个服务的真实校验：按清单登记的 verify 方式发起一次最小请求。 */
export async function verifyCredentials(entry: CatalogMcp, values: CredentialValues): Promise<{ ok: boolean; message: string }> {
  const verify = entry.credentials?.verify;
  if (!verify) return { ok: true, message: '该服务未登记校验方式，已保存凭据；可用性以实际调用为准' };
  const key = entry.credentials!.keys[0];
  const token = values[key];
  if (!token) return { ok: false, message: `缺少凭据 ${key}` };
  try {
    if (verify.kind === 'figma-me') {
      const response = await fetch('https://api.figma.com/v1/me', { headers: { 'X-Figma-Token': token }, signal: AbortSignal.timeout(15000) });
      if (response.ok) {
        const body = await response.json() as { email?: string; handle?: string };
        return { ok: true, message: `Figma 凭据有效（账号 ${body.handle ?? body.email ?? '未知'}）` };
      }
      const body = await response.text();
      return { ok: false, message: `Figma 校验失败 HTTP ${response.status}：${body.slice(0, 200)}。令牌可能过期或缺少 scope，请重新生成` };
    }
    if (verify.kind === 'yunxiao-mcp') {
      const url = entry.url!;
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-yunxiao-token': token },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'lm-spec-credentials', version: '0.1.0' } } }),
        signal: AbortSignal.timeout(15000),
      });
      if (response.ok) return { ok: true, message: '云效 MCP initialize 成功，凭据有效' };
      const body = await response.text();
      return { ok: false, message: `云效校验失败 HTTP ${response.status}：${body.slice(0, 200)}。令牌可能过期或权限不足，请重新生成` };
    }
    return { ok: false, message: `未知的校验方式 ${(verify as { kind: string }).kind}` };
  } catch (error) {
    return { ok: false, message: `校验请求失败：${(error as Error).message}` };
  }
}
