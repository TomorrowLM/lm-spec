import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline/promises';
import path from 'node:path';
import type { InitPreview } from '../init/index.js';
import { readYaml } from '../config/index.js';
import { collectFlowResources } from '../sync/index.js';
import { probeResources } from '../resources/index.js';

const GITNEXUS_VERSION = '1.6.12';

export type Choice = 'yes' | 'no';
export type GitNexusInitResult = {
  status: 'pending' | 'skipped' | 'unavailable' | 'succeeded' | 'failed';
  message: string;
  exitCode?: number;
  detail?: string;
  stage?: 'availability' | 'download' | 'analysis';
  warnings?: string[];
};

export function parseGitNexusChoice(value: string | boolean | undefined, flag: string): Choice | undefined {
  if (value === undefined) return undefined;
  if (value !== 'yes' && value !== 'no') throw new Error(`--${flag} 必须指定 yes 或 no`);
  return value;
}

async function ask(question: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stderr });
  try {
    const answer = await prompt.question(question);
    return /^(y|yes|是)$/i.test(answer.trim());
  } catch {
    return false;
  } finally {
    prompt.close();
  }
}

async function runGitNexus(root: string, allowDownload: boolean, commandArgs: string[]): Promise<{ exitCode: number; detail: string }> {
  const args = [allowDownload ? '--yes' : '--no-install', `gitnexus@${GITNEXUS_VERSION}`, ...commandArgs];
  // Windows 下 npm 提供的是 cmd shim。命令与参数都是固定常量，工作区作为 cwd 单独传入。
  const windows = process.platform === 'win32';
  const command = windows ? (process.env.ComSpec || 'cmd.exe') : 'npx';
  const invocation = windows ? ['/d', '/s', '/c', `npx.cmd ${args.join(' ')}`] : args;
  return new Promise((resolve) => {
    const child = spawn(command, invocation, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let detail = '';
    const add = (chunk: Buffer) => { detail = (detail + chunk.toString()).slice(-12000); };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    let settled = false;
    child.on('error', error => { if (!settled) { settled = true; resolve({ exitCode: 1, detail: error.message }); } });
    child.on('close', code => { if (!settled) { settled = true; resolve({ exitCode: code ?? 1, detail: detail.trim() }); } });
  });
}

/** 只在已选资源可用时询问；--yes 仅确认 init，不授权项目解析或下载。 */
export async function afterGitNexusInit(
  root: string,
  preview: InitPreview,
  choice: Choice | undefined,
  download: Choice | undefined,
): Promise<GitNexusInitResult | undefined> {
  let skills = preview.selection.skills.includes('gitnexus');
  let mcps = preview.selection.mcps.includes('gitnexus');
  try {
    const config = await readYaml(path.join(root, '.spec', 'config.yaml'));
    const user = await readYaml(path.join(root, '.spec', 'user.yaml'));
    skills ||= Array.isArray(user.initialization?.skills) && user.initialization.skills.includes('gitnexus');
    mcps ||= Array.isArray(user.initialization?.mcps) && user.initialization.mcps.includes('gitnexus');
    const flows: string[] = Array.isArray(config.flows?.enabled) ? config.flows.enabled : [];
    const scan = await collectFlowResources(root, flows, config.variables ?? {});
    for (const flow of Object.values(scan.flowResources)) {
      for (const node of Object.values(flow.nodes)) {
        skills ||= node.skills.includes('gitnexus');
        mcps ||= node.mcp.includes('gitnexus');
      }
    }
    // 初始化时剔除的缺失资源仍需要提示，但仅限实际启用的流程。
    for (const item of preview.removed) {
      if (flows.includes(item.flow) && item.name === 'gitnexus' && !item.reason.includes('用户未选择')) {
        if (item.kind === 'skill') skills = true;
        if (item.kind === 'mcp') mcps = true;
      }
    }
  } catch (error) {
    if (!skills && !mcps) return undefined;
    return { status: 'unavailable', message: `初始化后无法确认 GitNexus 实际选择：${(error as Error).message}` };
  }
  if (!skills && !mcps) return undefined;
  const probe = await probeResources(root, skills ? ['gitnexus'] : [], mcps ? ['gitnexus'] : []);
  const resources = [...probe.skills, ...probe.mcps];
  if (resources.every(item => item.missing)) {
    return { status: 'unavailable', message: '已选择 GitNexus，但所选技能或 MCP 尚不可用；请先按初始化提示补齐，再决定是否解析。' };
  }
  const interactive = Boolean(process.stdin.isTTY && process.stderr.isTTY);
  if (!choice && !interactive) {
    return { status: 'pending', message: 'GitNexus 项目解析待选择；重新执行 init 并指定 --gitnexus-index yes 或 no。--yes 不代表同意解析。' };
  }
  const accepted = choice === 'yes' || (!choice && await ask('初始化完成。是否使用 GitNexus 解析当前项目？会生成索引、可能更新 .git/info/exclude，GitNexus 还可能联网获取数据库扩展，默认否 [y/N]：'));
  if (!accepted) return { status: 'skipped', message: '已跳过 GitNexus 项目解析。' };
  let allowDownload = download === 'yes';
  const availability = await runGitNexus(root, false, ['--version']);
  if (availability.exitCode !== 0) {
    if (download === undefined && interactive) {
      process.stderr.write(`无法使用本机 GitNexus ${GITNEXUS_VERSION}：${availability.detail}\n`);
      allowDownload = await ask(`是否允许 npm 下载 GitNexus ${GITNEXUS_VERSION} 后继续？[y/N]：`);
    }
    if (!allowDownload) return { status: 'failed', stage: 'availability', exitCode: availability.exitCode, detail: availability.detail,
      message: '初始化已完成，但无法在不下载的情况下启动 GitNexus。请检查 npm 和本机缓存；允许下载时可加 --gitnexus-download yes 重试。' };
    const acquisition = await runGitNexus(root, true, ['--version']);
    if (acquisition.exitCode !== 0) return { status: 'failed', stage: 'download', exitCode: acquisition.exitCode, detail: acquisition.detail,
      message: '初始化已完成，但获取或启动 GitNexus 失败，请检查 npm、网络与错误信息。' };
  }
  const outcome = await runGitNexus(root, false, ['analyze', '--index-only']);
  if (outcome.exitCode !== 0) {
    return { status: 'failed', stage: 'analysis', exitCode: outcome.exitCode, detail: outcome.detail,
      message: '初始化已完成，但 GitNexus 项目解析失败；请检查项目和错误信息。' };
  }
  const warnings = /FTS extension unavailable|full-text\/BM25 search (?:is )?disabled/i.test(outcome.detail)
    ? ['GitNexus 全文 / BM25 搜索不可用：数据库 FTS 扩展未能加载，请检查解析详情或运行 gitnexus doctor。'] : [];
  return { status: 'succeeded', message: 'GitNexus 项目解析完成。', ...(outcome.detail ? { detail: outcome.detail } : {}), ...(warnings.length ? { warnings } : {}) };
}
