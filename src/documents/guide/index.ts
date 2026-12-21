import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectPath, readLayered, type PlainObject } from '../../project/config/index.js';

export type GuideAction = 'create' | 'update';

export interface GuidePreviewInput {
  /** 相对于 output.root/output.guide.dir 的 Markdown 文件路径。 */
  target?: string;
  content?: string;
  [key: string]: unknown;
}

export interface GuidePreview {
  target: string;
  absoluteTarget: string;
  action: GuideAction;
  baseContent: string | null;
  nextContent: string;
  diffSummary: string;
  hash: string;
  warnings: string[];
}

/** apply 接受 preview 返回的对象，也接受从状态文件恢复的同一份 JSON。 */
export type GuidePreviewLike = GuidePreview | PlainObject;

export interface GuideApplyResult {
  target: string;
  absoluteTarget: string;
  action: GuideAction;
  bytes: number;
}

function isRecord(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function section(value: unknown, label: string): PlainObject {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`配置项 ${label} 必须是对象`);
  return value;
}

function safeRelative(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}必须是非空字符串`);
  const text = value.trim();
  if (text.includes('\\') || text.includes('\0')) throw new Error(`${label}必须使用正斜杠，且只能位于项目指南目录内`);
  if (path.isAbsolute(text) || /^[a-zA-Z]:/.test(text) || text.startsWith('/')) throw new Error(`${label}不能使用绝对路径，且只能位于项目指南目录内`);
  const segments = text.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.') throw new Error(`${label}包含空的路径片段`);
    if (segment === '..') throw new Error(`目标路径 ${label}不能使用 ..，且只能位于项目指南目录内`);
  }
  return segments.join('/');
}

function posix(...segments: string[]): string {
  return segments.filter(Boolean).join('/');
}

export function resolveGuideRoot(config: unknown): string {
  const output = section(isRecord(config) ? config.output : undefined, 'output');
  const guide = section(output.guide, 'output.guide');
  const root = output.root === undefined ? 'docs' : safeRelative(output.root, 'output.root');
  const dir = guide.dir === undefined ? 'guide' : safeRelative(guide.dir, 'output.guide.dir');
  return posix(root, dir);
}

function isWithin(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function stableStringify(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as PlainObject)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}

function previewHash(preview: Pick<GuidePreview, 'target' | 'action' | 'baseContent' | 'nextContent'>): string {
  const fingerprint = { target: preview.target, action: preview.action, baseContent: preview.baseContent, nextContent: preview.nextContent };
  return createHash('sha256').update(stableStringify(fingerprint), 'utf8').digest('hex');
}

function lineCounts(content: string): string[] {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

function changedLines(before: string[], after: string[]): { added: number; removed: number } {
  const counts = new Map<string, number>();
  for (const line of before) counts.set(line, (counts.get(line) ?? 0) + 1);
  let added = 0;
  let removed = 0;
  for (const line of after) {
    const remaining = counts.get(line) ?? 0;
    if (remaining > 0) counts.set(line, remaining - 1);
    else added += 1;
  }
  for (const remaining of counts.values()) removed += remaining;
  return { added, removed };
}

function summarizeDiff(action: GuideAction, baseContent: string | null, nextContent: string, target: string): string {
  const after = lineCounts(nextContent);
  if (action === 'create') return `新建 ${target}，写入 ${after.length} 行 / ${Buffer.byteLength(nextContent, 'utf8')} 字节`;
  const before = lineCounts(baseContent ?? '');
  const { added, removed } = changedLines(before, after);
  return `整篇替换 ${target}：原 ${before.length} 行 / ${(baseContent ?? '').length} 字符 → 新 ${after.length} 行，估算新增 ${added} 行、删除 ${removed} 行`;
}

interface GuideLocations {
  guideDir: string;
}

async function readLocations(root: string): Promise<GuideLocations> {
  let merged: { config: PlainObject };
  try {
    merged = await readLayered(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? (error as { cause?: NodeJS.ErrnoException })?.cause?.code;
    if (code === 'ENOENT') throw new Error('缺少 .spec/config.yaml 或项目输出配置，无法确定 guide 文档位置', { cause: error });
    throw error;
  }
  return { guideDir: resolveGuideRoot(merged.config) };
}

async function locateTarget(root: string, locations: GuideLocations, relativeTarget: string): Promise<string> {
  if (!relativeTarget.toLowerCase().endsWith('.md')) throw new Error('guide target 必须是 Markdown 文件（.md）');
  const absoluteTarget = await projectPath(root, path.join(locations.guideDir, relativeTarget));
  const guideDir = await projectPath(root, locations.guideDir);
  if (!isWithin(guideDir, path.resolve(absoluteTarget))) throw new Error(`目标路径超出项目指南目录：${relativeTarget}`);
  const [guideReal, targetReal] = await Promise.all([existingRealpath(guideDir), existingRealpath(absoluteTarget)]);
  if (targetReal !== guideReal && !isWithin(guideReal, targetReal)) throw new Error(`目标路径通过链接超出项目指南目录：${relativeTarget}`);
  return absoluteTarget;
}

async function existingRealpath(target: string): Promise<string> {
  let ancestor = target;
  while (true) {
    try {
      return await realpath(ancestor);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
      const next = path.dirname(ancestor);
      if (next === ancestor) throw error;
      ancestor = next;
    }
  }
}

export async function previewGuide(root: string, input: GuidePreviewInput): Promise<GuidePreview> {
  const locations = await readLocations(root);
  const content = input.content;
  if (typeof content !== 'string' || content.trim() === '') throw new Error('guide 文档内容必须是非空字符串');
  const relativeTarget = safeRelative(input.target, 'guide target');
  const absoluteTarget = await locateTarget(root, locations, relativeTarget);

  let baseContent: string | null = null;
  let action: GuideAction = 'create';
  const warnings: string[] = [];
  try {
    baseContent = await readFile(absoluteTarget, 'utf8');
    action = 'update';
    warnings.push('目标 guide 文档已存在，应用前请核对差异并确认整篇替换');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }

  const target = posix(locations.guideDir, relativeTarget);
  const preview: GuidePreview = {
    target,
    absoluteTarget,
    action,
    baseContent,
    nextContent: content,
    diffSummary: summarizeDiff(action, baseContent, content, target),
    hash: '',
    warnings,
  };
  preview.hash = previewHash(preview);
  return preview;
}

function assertPreview(value: GuidePreviewLike): GuidePreview {
  const preview = value as GuidePreview;
  if (!isRecord(preview)) throw new Error('guide 预览无效，请重新预览');
  if (typeof preview.target !== 'string' || !preview.target || typeof preview.nextContent !== 'string') throw new Error('guide 预览缺少目标路径或待写入内容，请重新预览');
  if (preview.action !== 'create' && preview.action !== 'update') throw new Error('guide 预览的操作类型无效，请重新预览');
  if (typeof preview.hash !== 'string' || !preview.hash) throw new Error('guide 预览缺少校验值，请重新预览');
  if (preview.baseContent !== null && typeof preview.baseContent !== 'string') throw new Error('guide 预览的原始内容无效，请重新预览');
  if (previewHash(preview) !== preview.hash) throw new Error('guide 预览内容已变化或不完整，请重新预览后再应用');
  return preview;
}

async function readCurrent(absoluteTarget: string): Promise<string | null> {
  try {
    return await readFile(absoluteTarget, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return null;
  }
}

export async function applyGuide(root: string, value: GuidePreviewLike, confirmed: boolean): Promise<GuideApplyResult> {
  if (confirmed !== true) throw new Error('未经确认不写入 guide 文档：请先向用户展示差异并取得确认后重试');
  const preview = assertPreview(value);
  const locations = await readLocations(root);
  const relativeTarget = safeRelative(preview.target.replace(/\\/g, '/'), 'guide target');
  const prefix = `${locations.guideDir}/`;
  if (!relativeTarget.startsWith(prefix)) throw new Error(`guide 路径超出配置范围：${preview.target}`);
  const withinGuide = relativeTarget.slice(prefix.length);
  const absoluteTarget = await locateTarget(root, locations, withinGuide);
  if (path.resolve(absoluteTarget) !== path.resolve(preview.absoluteTarget)) throw new Error('guide 预览的目标路径与当前配置不一致，请重新预览');

  const current = await readCurrent(absoluteTarget);
  if (current !== preview.baseContent) {
    throw new Error(`目标文件在预览之后已变化，为避免覆盖差异内容未执行写入，请重新预览：${preview.target}`);
  }

  await mkdir(path.dirname(absoluteTarget), { recursive: true });
  const bytes = Buffer.byteLength(preview.nextContent, 'utf8');
  try {
    await writeFile(absoluteTarget, preview.nextContent, preview.action === 'create' ? { encoding: 'utf8', flag: 'wx' } : { encoding: 'utf8', flag: 'w' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
      throw new Error(`目标文件在预览之后已出现，为避免覆盖既有内容未执行写入，请重新预览：${preview.target}`, { cause: error });
    }
    throw error;
  }
  return { target: preview.target, absoluteTarget, action: preview.action, bytes };
}
