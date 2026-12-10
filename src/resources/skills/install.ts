import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { validName } from '../../project/config/index.js';
import { catalogSkill, loadCatalog, type ResourceCatalog } from '../catalog/index.js';
import { copySkillFiles, locateSkillInSource, projectSkillsRoot, sharedSkillsRoot, skillSources, type SkillSourceFile } from './index.js';

const run = promisify(execFile);

export type SkillInstallTarget = 'project' | 'shared';

export interface SkillInstallPreview {
  name: string;
  target: SkillInstallTarget;
  /** 安装目标目录的绝对路径；shared 位于用户级公共目录，在项目工作区之外。 */
  targetDir: string;
  source: { kind: 'local' | 'git'; display: string };
  /** 命中清单时记录来源 id 与技能在来源中的路径，便于核对取的是哪一份。 */
  catalog?: { file: string; source: string; path: string };
  /** 相对 targetDir 的正斜杠路径。 */
  files: { path: string; content: string }[];
  /** 目标已存在、本次不覆盖的文件。 */
  skipped: string[];
  warnings: string[];
  hash: string;
}

export interface SkillInstallApplyResult {
  name: string;
  target: SkillInstallTarget;
  targetDir: string;
  created: string[];
  skipped: string[];
}

async function isFile(target: string): Promise<boolean> {
  try {
    return (await stat(target)).isFile();
  } catch {
    return false;
  }
}

async function exists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

/** 解析安装目标目录；名称先校验，再确认结果仍在该技能根目录内。 */
export function installTargetDir(root: string, name: string, target: SkillInstallTarget): string {
  validName(name, '技能名称');
  if (target !== 'project' && target !== 'shared') throw new Error("--to 只能是 'project' 或 'shared'");
  const base = target === 'project' ? projectSkillsRoot(root) : sharedSkillsRoot();
  const directory = path.resolve(base, name);
  const relative = path.relative(base, directory);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`技能名称导致安装路径越界：${name}`);
  return directory;
}

interface ResolvedSource {
  kind: 'local' | 'git';
  display: string;
  files: SkillSourceFile[];
  catalog?: { file: string; source: string; path: string };
  dispose: () => Promise<void>;
}

/** 从本地目录取技能：清单给了精确路径就按路径取，否则接受技能库根目录或单个技能目录。 */
async function fromLocal(directory: string, name: string, relative?: string): Promise<SkillSourceFile[] | null> {
  if (relative) {
    const exact = path.resolve(directory, relative);
    const inside = path.relative(path.resolve(directory), exact);
    if (inside.startsWith('..') || path.isAbsolute(inside)) throw new Error(`清单路径越界：${relative}`);
    return (await isFile(path.join(exact, 'SKILL.md'))) ? copySkillFiles(exact) : null;
  }
  if (await isFile(path.join(directory, 'SKILL.md'))) return copySkillFiles(directory);
  const located = await locateSkillInSource(directory, name);
  return located ? copySkillFiles(located) : null;
}

/** 浅克隆来源仓库到临时目录后取技能；用完即删，不留常驻缓存。 */
async function fromGit(url: string, name: string, relative?: string, ref?: string): Promise<{ files: SkillSourceFile[]; checkout: string } | null> {
  const checkout = await mkdtemp(path.join(tmpdir(), 'lm-spec-skill-'));
  try {
    const args = ['clone', '--depth', '1', '--quiet'];
    if (ref) args.push('--branch', ref);
    args.push(url, checkout);
    await run('git', args, { timeout: 120000, windowsHide: true });
  } catch (error) {
    await rm(checkout, { recursive: true, force: true });
    throw new Error(`无法获取技能来源 ${url}：${(error as Error).message}。可改用 --from <本地技能目录> 离线安装`, { cause: error });
  }
  const located = relative ? path.resolve(checkout, relative) : await locateSkillInSource(checkout, name);
  if (!located || !(await isFile(path.join(located, 'SKILL.md')))) { await rm(checkout, { recursive: true, force: true }); return null; }
  const files = await copySkillFiles(located);
  return { files, checkout };
}

/**
 * 按清单确定来源。清单给出精确 path，因此嵌套技能（如 skill-routing/skills/find-skills）也能取到。
 * 顺序：显式 --from 目录 → 清单来源的本地副本 → 环境变量指定的本地库 → 克隆清单来源。
 * 给了 --from 就只用它，全程不联网。
 */
async function resolveSource(root: string, name: string, from?: string): Promise<ResolvedSource> {
  let catalog: ResourceCatalog | null = null;
  try {
    catalog = await loadCatalog(root);
  } catch {
    // 清单缺失或损坏时退回按名字查找，不阻断安装。
  }
  const entry = catalog ? catalogSkill(catalog, name) : null;
  const mark = entry && catalog ? { file: catalog.file, source: entry.skill.source, path: entry.skill.path } : undefined;

  if (from) {
    const directory = path.resolve(from);
    if (!(await exists(directory))) throw new Error(`技能来源目录不存在：${directory}`);
    const files = await fromLocal(directory, name, entry?.skill.path);
    if (!files?.length) throw new Error(`来源 ${directory} 中没有技能 ${name}${entry ? `（清单路径 ${entry.skill.path}）` : `（需要 ${name}/SKILL.md）`}`);
    return { kind: 'local', display: directory, files, ...(mark ? { catalog: mark } : {}), dispose: async () => {} };
  }

  const tried: string[] = [];
  // 本机已有的工作副本只能由环境变量或 --from 指定；清单不保存任何本机路径。
  const configured = process.env.LM_SPEC_SKILL_SOURCE_DIR;
  if (configured) {
    const directory = path.resolve(configured);
    tried.push(directory);
    if (await exists(directory)) {
      const files = await fromLocal(directory, name, entry?.skill.path);
      if (files?.length) return { kind: 'local', display: directory, files, ...(mark ? { catalog: mark } : {}), dispose: async () => {} };
    }
  }

  if (entry) {
    tried.push(entry.source.display);
    // HTTPS 不可达时回退 SSH；两者都失败才报错，并保留最后一次的原因。
    const urls = [entry.source.url, ...(entry.source.sshUrl ? [entry.source.sshUrl] : [])];
    let lastError: Error | null = null;
    for (const url of urls) {
      try {
        const fetched = await fromGit(url, name, entry.skill.path, entry.source.ref);
        if (fetched) {
          return { kind: 'git', display: entry.source.display, files: fetched.files, catalog: mark!, dispose: () => rm(fetched.checkout, { recursive: true, force: true }) };
        }
        throw new Error(`清单登记的来源 ${entry.source.display} 中找不到 ${entry.skill.path}/SKILL.md，请核对资源清单 ${catalog!.file} 或用 --from 指定本地目录`);
      } catch (error) {
        lastError = error as Error;
      }
    }
    throw lastError!;
  }

  const bundled = catalog?.bundledSkills[name];
  if (bundled) {
    throw new Error(`技能 ${name} 随 ${bundled.providedBy} 分发，没有远程仓库可下载。${bundled.note ?? ''}也可用 --from <本地技能目录> 从已有副本安装`);
  }

  // 清单未收录该技能：退回按名字在已配置来源中查找。
  for (const source of skillSources()) {
    tried.push(source.display);
    const fetched = await fromGit(source.url, name);
    if (fetched) return { kind: 'git', display: source.display, files: fetched.files, dispose: () => rm(fetched.checkout, { recursive: true, force: true }) };
  }
  throw new Error(`在以下来源都没有找到技能 ${name}：${tried.join('、') || '未配置任何来源'}。请确认名称，把它补进资源清单${catalog ? ` ${catalog.file}` : ''}，或用 --from <本地技能目录> 指定来源`);
}

/**
 * 预览技能安装：只读来源与目标，不写任何文件。
 * 目标已存在的文件一律跳过，不覆盖用户已有技能。
 */
export async function previewSkillInstall(root: string, name: string, target: SkillInstallTarget, from?: string): Promise<SkillInstallPreview> {
  const targetDir = installTargetDir(root, name, target);
  const source = await resolveSource(root, name, from);
  try {
    const files: { path: string; content: string }[] = [];
    const skipped: string[] = [];
    const warnings: string[] = [];
    for (const file of source.files) {
      if (await exists(path.join(targetDir, file.relative))) { skipped.push(file.relative); continue; }
      files.push({ path: file.relative, content: file.content });
    }
    if (!source.files.some((file) => file.relative === 'SKILL.md')) warnings.push(`来源中的 ${name} 没有顶层 SKILL.md，安装后仍不会被识别为可用技能`);
    if (skipped.length) warnings.push(`${targetDir} 下已有 ${skipped.length} 个同名文件，保留原内容不覆盖`);
    if (!files.length) warnings.push('目标已具备该技能的全部文件，本次无需写入');
    if (target === 'shared') warnings.push(`安装位置 ${targetDir} 在项目工作区之外，属于用户级公共技能目录`);
    const preview: SkillInstallPreview = { name, target, targetDir, source: { kind: source.kind, display: source.display }, ...(source.catalog ? { catalog: source.catalog } : {}), files, skipped, warnings, hash: '' };
    preview.hash = digest({ name, target, targetDir, files, skipped });
    return preview;
  } finally {
    await source.dispose();
  }
}

/** 按预览写入技能文件；预览之后出现同名文件时中止，避免覆盖。 */
export async function applySkillInstall(root: string, preview: SkillInstallPreview): Promise<SkillInstallApplyResult> {
  if (!preview || typeof preview !== 'object') throw new Error('技能安装预览无效，请重新预览');
  if (digest({ name: preview.name, target: preview.target, targetDir: preview.targetDir, files: preview.files, skipped: preview.skipped }) !== preview.hash) {
    throw new Error('技能安装预览已过期或内容变化，请重新预览后再应用');
  }
  if (path.resolve(preview.targetDir) !== installTargetDir(root, preview.name, preview.target)) throw new Error('技能安装目标与当前工作区或公共目录不一致，请重新预览');
  for (const file of preview.files) {
    const absolute = path.resolve(preview.targetDir, file.path);
    const relative = path.relative(preview.targetDir, absolute);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`技能文件路径越界：${file.path}`);
    if (await exists(absolute)) throw new Error(`目标文件在预览之后已出现，为避免覆盖未执行写入，请重新预览：${absolute}`);
  }
  const created: string[] = [];
  for (const file of preview.files) {
    const absolute = path.resolve(preview.targetDir, file.path);
    await mkdir(path.dirname(absolute), { recursive: true });
    await writeFile(absolute, file.content, { encoding: 'utf8', flag: 'wx' });
    created.push(file.path);
  }
  if (!(await isFile(path.join(preview.targetDir, 'SKILL.md')))) throw new Error(`安装结果缺少 SKILL.md，技能仍不可用：${preview.targetDir}`);
  return { name: preview.name, target: preview.target, targetDir: preview.targetDir, created, skipped: preview.skipped };
}
