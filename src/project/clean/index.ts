import { createHash } from 'node:crypto';
import { access, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { projectPath } from '../config/index.js';
import { sharedSkillsRoot } from '../../resources/skills/index.js';
import { AGENTS_MD_BEGIN, AGENTS_MD_END, AGENTS_MD_LEGACY_BEGIN, agentsMdTemplate } from '../init/index.js';

/**
 * lm-spec clean：清除 init 生成的文件和内容。
 * 范围由设计确认锁定为三处：项目 .spec 目录、AGENTS.md 的 lm-spec 标记段、项目外公共技能；
 * 删 .spec 时若其中含 .gitnexus 索引，一并从 GitNexus 全局注册表注销本仓库，避免悬空条目。
 * docs/、.git/info/exclude、项目根 .gitnexus 不在本次范围。
 */

export interface CleanOptions {
  /** 保留项目外公共技能，只清项目内（用户目录影响所有项目，默认仍删，由调用方按需关闭）。 */
  keepShared?: boolean;
  /** 注入环境变量以便测试；缺省用 process.env。 */
  environment?: NodeJS.ProcessEnv;
}

export type AgentsMdAction = 'strip' | 'delete' | 'keep' | 'absent';

export interface CleanPreview {
  /** 项目内 .spec 目录的状态；exists 为真时整个递归删除。 */
  spec: { path: string; exists: boolean; hasGitNexus: boolean };
  /** AGENTS.md 的处理计划。strip 写回剥离标记段后的内容，delete 删除整文件。 */
  agentsMd: { path: string; action: AgentsMdAction; note: string; baseline: string | null; content: string | null };
  /** 项目外公共技能目录（绝对路径）。 */
  sharedSkill: { targetDir: string; exists: boolean; willRemove: boolean };
  /** GitNexus 全局注册表条目；仅当 .spec/.gitnexus 存在时才可能为 willRemove。 */
  registry: { file: string; repoPath: string; willRemove: boolean };
  warnings: string[];
  /** 无任何可清除内容时为真，CLI 据此报告空操作。 */
  empty: boolean;
  hash: string;
}

export interface CleanResult {
  removed: string[];
  agentsMd: string;
  registry: string;
  sharedSkill: string;
  warnings: string[];
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

async function exists(absolute: string): Promise<boolean> {
  try {
    await access(absolute);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

async function isDirectory(absolute: string): Promise<boolean> {
  try {
    return (await stat(absolute)).isDirectory();
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

/** 与 GitNexus 一致的路径比较：Windows 下大小写不敏感。 */
function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** GitNexus 全局目录：GITNEXUS_HOME 优先，否则 ~/.gitnexus。与 GitNexus getGlobalDir 对齐。 */
function gitNexusGlobalDir(environment: NodeJS.ProcessEnv): string {
  return environment.GITNEXUS_HOME || path.join(homedir(), '.gitnexus');
}

/**
 * 规划 AGENTS.md 的处理，与 init 的 injectAgentsMdSection 保守策略对齐：
 * - 标记配对：只剥离标记段，剥离后为空则删文件；
 * - 标记不完整或顺序异常：抛错拒绝，绝不猜删；
 * - 无标记但逐字等于 init 模板：判定纯 init 新建，删文件；
 * - 其余：不含 lm-spec 内容，保留不动。
 */
function planAgentsMd(content: string): { action: AgentsMdAction; note: string; content: string | null } {
  const hasBegin = content.includes(AGENTS_MD_BEGIN);
  const hasEnd = content.includes(AGENTS_MD_END);
  if (hasBegin || hasEnd) {
    const begin = content.indexOf(AGENTS_MD_BEGIN);
    const end = content.indexOf(AGENTS_MD_END);
    if (!(hasBegin && hasEnd && begin >= 0 && end > begin)) {
      throw new Error('AGENTS.md 中的 lm-spec 标记不完整或顺序异常，请先手工修复标记后再执行 clean，本次未做任何改动');
    }
    const head = content.slice(0, begin).replace(/\s+$/, '');
    const tail = content.slice(end + AGENTS_MD_END.length).replace(/^\s+/, '');
    const stripped = tail ? `${head ? `${head}\n\n` : ''}${tail}\n` : head ? `${head}\n` : '';
    if (!stripped.trim()) return { action: 'delete', note: 'AGENTS.md 仅含 lm-spec 标记段，删除整文件', content: null };
    return { action: 'strip', note: '移除 AGENTS.md 的 lm-spec 标记段，保留其余内容', content: stripped };
  }
  if (content.includes(AGENTS_MD_LEGACY_BEGIN)) {
    throw new Error('AGENTS.md 含旧版不完整标记，请先手工修复标记后再执行 clean，本次未做任何改动');
  }
  if (content.replace(/\s+$/, '') === agentsMdTemplate().replace(/\s+$/, '')) {
    return { action: 'delete', note: 'AGENTS.md 与 init 模板一致，判定为 init 新建，删除整文件', content: null };
  }
  return { action: 'keep', note: 'AGENTS.md 不含 lm-spec 生成内容，保留', content: null };
}

/** 生成清理预览：只读项目与用户目录，不删除也不修改任何文件。 */
export async function previewClean(root: string, options: CleanOptions = {}): Promise<CleanPreview> {
  const environment = options.environment ?? process.env;
  const warnings: string[] = [];

  const specAbsolute = await projectPath(root, '.spec');
  const specExists = await isDirectory(specAbsolute);
  const specHasGitNexus = specExists && await isDirectory(path.join(specAbsolute, '.gitnexus'));

  const agentsAbsolute = await projectPath(root, 'AGENTS.md');
  const agentsExists = await exists(agentsAbsolute);
  let agentsAction: AgentsMdAction = 'absent';
  let agentsNote = 'AGENTS.md 不存在';
  let agentsBaseline: string | null = null;
  let agentsContent: string | null = null;
  if (agentsExists) {
    agentsBaseline = await readFile(agentsAbsolute, 'utf8');
    const plan = planAgentsMd(agentsBaseline);
    agentsAction = plan.action;
    agentsNote = plan.note;
    agentsContent = plan.content;
  }

  const sharedTargetDir = path.join(sharedSkillsRoot(environment), 'lm-spec');
  const sharedExists = await exists(sharedTargetDir);
  const sharedWillRemove = sharedExists && !options.keepShared;
  if (sharedExists) warnings.push(`公共技能 ${sharedTargetDir} 位于用户目录，删除会影响本机所有 lm-spec 项目${options.keepShared ? '；已按 --keep-shared 保留' : ''}`);

  // 仅当本次会删除 .spec/.gitnexus 索引时，才需要注销注册表，避免留下指向已删目录的悬空条目。
  const registryFile = path.join(gitNexusGlobalDir(environment), 'registry.json');
  const repoPath = path.resolve(root);
  let registryWillRemove = false;
  if (specHasGitNexus) {
    if (await exists(registryFile)) {
      try {
        const list: unknown = JSON.parse(await readFile(registryFile, 'utf8'));
        if (Array.isArray(list)) registryWillRemove = list.some(item => Boolean(item) && typeof (item as { path?: unknown }).path === 'string' && samePath(path.resolve((item as { path: string }).path), repoPath));
      } catch {
        warnings.push(`GitNexus 注册表 ${registryFile} 无法解析，本次不修改它，请手工确认是否残留本仓库条目`);
      }
    }
  }

  const empty = !specExists && agentsAction !== 'strip' && agentsAction !== 'delete' && !sharedExists && !registryWillRemove;

  const preview: CleanPreview = {
    spec: { path: '.spec', exists: specExists, hasGitNexus: specHasGitNexus },
    agentsMd: { path: 'AGENTS.md', action: agentsAction, note: agentsNote, baseline: agentsBaseline, content: agentsContent },
    sharedSkill: { targetDir: sharedTargetDir, exists: sharedExists, willRemove: sharedWillRemove },
    registry: { file: registryFile, repoPath, willRemove: registryWillRemove },
    warnings,
    empty,
    hash: '',
  };
  preview.hash = cleanHash(preview);
  return preview;
}

function cleanHash(preview: CleanPreview): string {
  return digest({
    spec: preview.spec,
    agentsMd: { action: preview.agentsMd.action, baseline: preview.agentsMd.baseline, content: preview.agentsMd.content },
    sharedSkill: preview.sharedSkill,
    registry: preview.registry,
  });
}

function assertPreview(preview: CleanPreview): void {
  if (!preview || typeof preview !== 'object') throw new Error('清理预览无效，请重新预览');
  if (cleanHash(preview) !== preview.hash) throw new Error('清理预览已过期或内容变化，请重新预览后再执行');
}

/** 从注册表移除本仓库条目；保留其余条目与结构，仅过滤匹配项。 */
async function deregisterRegistry(file: string, repoPath: string): Promise<boolean> {
  const list: unknown = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(list)) throw new Error(`GitNexus 注册表 ${file} 顶层不是数组，拒绝改写`);
  const kept = list.filter(item => !(Boolean(item) && typeof (item as { path?: unknown }).path === 'string' && samePath(path.resolve((item as { path: string }).path), repoPath)));
  if (kept.length === list.length) return false;
  await writeFile(file, `${JSON.stringify(kept, null, 2)}\n`, 'utf8');
  return true;
}

/**
 * 按预览执行清理。顺序：先注销注册表，再处理 AGENTS.md，最后删除目录，
 * 使任一前置步骤失败时不会留下"索引已删但注册表未清"的中间状态。
 */
export async function applyClean(root: string, preview: CleanPreview, options: { environment?: NodeJS.ProcessEnv } = {}): Promise<CleanResult> {
  assertPreview(preview);
  const environment = options.environment ?? process.env;
  const removed: string[] = [];
  const warnings: string[] = [...preview.warnings];

  let registry = '未涉及';
  if (preview.registry.willRemove) {
    registry = (await deregisterRegistry(preview.registry.file, preview.registry.repoPath)) ? `已从 ${preview.registry.file} 注销本仓库` : '注册表中无本仓库条目，未改动';
  }

  let agentsMd = '未改动';
  if (preview.agentsMd.action === 'strip' || preview.agentsMd.action === 'delete') {
    const absolute = await projectPath(root, 'AGENTS.md');
    if (await exists(absolute)) {
      const current = await readFile(absolute, 'utf8');
      if (current !== preview.agentsMd.baseline) throw new Error('AGENTS.md 在预览之后已变化，为避免覆盖未执行清理，请重新预览');
      if (preview.agentsMd.action === 'delete') {
        await rm(absolute, { force: true });
        agentsMd = '已删除 AGENTS.md';
      } else {
        await writeFile(absolute, preview.agentsMd.content as string, 'utf8');
        agentsMd = '已移除 AGENTS.md 的 lm-spec 标记段';
      }
    } else agentsMd = 'AGENTS.md 已不存在，跳过';
  }

  if (preview.spec.exists) {
    const absolute = await projectPath(root, '.spec');
    if (await isDirectory(absolute)) {
      await rm(absolute, { recursive: true, force: true });
      removed.push('.spec');
    }
  }

  let sharedSkill = '未涉及';
  if (preview.sharedSkill.willRemove) {
    const base = sharedSkillsRoot(environment);
    const relative = path.relative(path.resolve(base), path.resolve(preview.sharedSkill.targetDir));
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`公共技能目录越界，拒绝删除：${preview.sharedSkill.targetDir}`);
    if (await exists(preview.sharedSkill.targetDir)) {
      await rm(preview.sharedSkill.targetDir, { recursive: true, force: true });
      sharedSkill = `已删除公共技能 ${preview.sharedSkill.targetDir}`;
    } else sharedSkill = '公共技能目录已不存在，跳过';
  } else if (preview.sharedSkill.exists) sharedSkill = '按 --keep-shared 保留';

  if (removed.length === 0 && agentsMd === '未改动' && !preview.registry.willRemove && sharedSkill === '未涉及') warnings.push('没有可清除内容');

  return { removed, agentsMd, registry, sharedSkill, warnings };
}
