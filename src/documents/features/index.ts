import { createHash } from 'node:crypto';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectPath, readLayered, type FeatureMode, type PlainObject } from '../../project/config/index.js';

export type { FeatureMode };

export type FeatureAction = 'create' | 'update';

export interface FeaturePreviewInput {
  pagePath?: string;
  module?: string;
  feature?: string;
  content?: string;
  [key: string]: unknown;
}

export interface FeaturePreview {
  target: string;
  absoluteTarget: string;
  action: FeatureAction;
  baseContent: string | null;
  nextContent: string;
  diffSummary: string;
  mode: FeatureMode;
  hash: string;
  warnings: string[];
}

/** apply 接受 preview 返回的对象，也接受从状态文件恢复的同一份 JSON。 */
export type FeaturePreviewLike = FeaturePreview | PlainObject;

export interface FeatureApplyResult {
  target: string;
  absoluteTarget: string;
  action: FeatureAction;
  bytes: number;
}

const DEFAULT_OUTPUT_ROOT = 'docs';
const DEFAULT_FEATURES_DIR = 'features';
const DEFAULT_TEMPLATES: Record<'page' | 'module' | 'feature', string> = {
  page: '{pagePath}/index.md',
  module: '{module}/README.md',
  feature: '{module}/{feature}.md',
};
const MODE_CONFIRM_HINT = '请在 .spec/config.yaml（团队默认）或 .spec/user.yaml（个人覆盖）的 features.mode 中确认使用 page 或 module，未确认时不做猜测';

function isRecord(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function section(value: unknown, label: string): PlainObject {
  if (value === undefined) return {};
  if (!isRecord(value)) throw new Error(`配置项 ${label} 必须是对象`);
  return value;
}

function template(features: PlainObject, key: keyof typeof DEFAULT_TEMPLATES): string {
  const value = features[key];
  if (value === undefined) return DEFAULT_TEMPLATES[key];
  if (typeof value !== 'string' || !value.trim()) throw new Error(`output.features.${key} 必须是非空字符串`);
  return value;
}

function safeRelative(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}必须是非空字符串`);
  const text = value.trim();
  if (text.includes('\\') || text.includes('\0')) throw new Error(`${label}包含不支持的分隔符，功能说明路径必须落在配置的范围内部`);
  if (path.isAbsolute(text) || /^[a-zA-Z]:/.test(text) || text.startsWith('/')) throw new Error(`${label}不能使用绝对路径，功能说明路径必须落在配置的范围内部`);
  const segments = text.split('/');
  for (const segment of segments) {
    if (!segment || segment === '.') throw new Error(`${label}包含空的路径片段`);
    if (segment === '..') throw new Error(`${label}不能使用 ..，功能说明路径必须落在配置的范围内部`);
  }
  return segments.join('/');
}

function expand(templateText: string, values: Record<string, string>, label: string): string {
  const used: Record<string, string> = {};
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) used[`{${key}}`] = value;
  }
  const expanded = templateText.replace(/\{[a-zA-Z_][\w]*\}/g, (placeholder) => {
    if (!(placeholder in used)) throw new Error(`功能说明命名模板 ${templateText} 使用了无法解析的占位符 ${placeholder}`);
    return used[placeholder];
  });
  return safeRelative(expanded, label);
}

function posix(...segments: string[]): string {
  return segments.filter(Boolean).join('/');
}

export function resolveFeaturesRoot(config: unknown): string {
  const output = section(isRecord(config) ? config.output : undefined, 'output');
  const features = section(output.features, 'output.features');
  const root = output.root === undefined ? DEFAULT_OUTPUT_ROOT : safeRelative(output.root, 'output.root');
  const dir = features.dir === undefined ? DEFAULT_FEATURES_DIR : safeRelative(features.dir, 'output.features.dir');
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

function previewHash(preview: Pick<FeaturePreview, 'target' | 'action' | 'baseContent' | 'nextContent'>): string {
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

function summarizeDiff(action: FeatureAction, baseContent: string | null, nextContent: string, target: string): string {
  const after = lineCounts(nextContent);
  if (action === 'create') return `新建 ${target}，写入 ${after.length} 行 / ${Buffer.byteLength(nextContent, 'utf8')} 字节`;
  const before = lineCounts(baseContent ?? '');
  const { added, removed } = changedLines(before, after);
  return `整篇替换 ${target}：原 ${before.length} 行 / ${(baseContent ?? '').length} 字符 → 新 ${after.length} 行，估算新增 ${added} 行、删除 ${removed} 行`;
}

interface FeatureLocations {
  mode: FeatureMode;
  featuresDir: string;
  pageSourceRoot: string | null;
  templates: Record<'page' | 'module' | 'feature', string>;
}

async function readLocations(root: string): Promise<FeatureLocations> {
  // 走分层合并视图：features.mode 与 output 都取生效值（config 被 user 覆盖后）。
  let merged: { config: PlainObject };
  try {
    merged = await readLayered(root);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code ?? (error as { cause?: NodeJS.ErrnoException })?.cause?.code;
    if (code === 'ENOENT') throw new Error(`缺少 .spec/config.yaml 或 .spec/user.yaml，无法确定功能说明模式。${MODE_CONFIRM_HINT}`, { cause: error });
    throw error;
  }
  const config = merged.config;
  const mode = section(config.features, 'features').mode;
  if (mode !== 'page' && mode !== 'module') throw new Error(`功能说明模式缺失或无效（当前为 ${JSON.stringify(mode) ?? '未设置'}）。${MODE_CONFIRM_HINT}`);
  const output = section(config.output, 'output');
  const features = section(output.features, 'output.features');
  const pageSourceRoot = features.pageSourceRoot === undefined ? null : safeRelative(features.pageSourceRoot, 'output.features.pageSourceRoot');
  return {
    mode,
    featuresDir: resolveFeaturesRoot(config),
    pageSourceRoot,
    templates: { page: template(features, 'page'), module: template(features, 'module'), feature: template(features, 'feature') },
  };
}

function resolveRelativeTarget(locations: FeatureLocations, input: FeaturePreviewInput, warnings: string[]): string {
  if (locations.mode === 'page') {
    const pagePath = safeRelative(input.pagePath, 'pagePath');
    return expand(locations.templates.page, { pagePath }, '功能说明相对路径');
  }
  const module = safeRelative(input.module, 'module');
  if (input.feature === undefined) return expand(locations.templates.module, { module }, '模块索引相对路径');
  const feature = safeRelative(input.feature, 'feature');
  const detail = expand(locations.templates.feature, { module, feature }, '功能说明相对路径');
  if (detail === expand(locations.templates.module, { module }, '模块索引相对路径')) warnings.push('功能说明文件与模块索引同名，请确认归属后再应用');
  return detail;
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

async function locateTarget(root: string, locations: FeatureLocations, relativeTarget: string): Promise<{ absoluteTarget: string; featuresDir: string }> {
  const absoluteTarget = await projectPath(root, path.join(locations.featuresDir, relativeTarget));
  const featuresDir = await projectPath(root, locations.featuresDir);
  if (!isWithin(featuresDir, path.resolve(absoluteTarget)) && path.resolve(absoluteTarget) !== path.resolve(featuresDir)) throw new Error(`功能说明路径超出配置的范围：${relativeTarget}`);
  const [featuresReal, targetReal] = await Promise.all([existingRealpath(featuresDir), existingRealpath(absoluteTarget)]);
  if (!isWithin(featuresReal, targetReal) && targetReal !== featuresReal) throw new Error(`功能说明路径通过链接超出配置的范围：${relativeTarget}`);
  return { absoluteTarget, featuresDir };
}

export async function previewFeature(root: string, input: FeaturePreviewInput): Promise<FeaturePreview> {
  const locations = await readLocations(root);
  const content = input.content;
  if (typeof content !== 'string' || content.trim() === '') throw new Error('功能说明内容必须是非空字符串');
  const warnings: string[] = [];
  const relativeTarget = resolveRelativeTarget(locations, input, warnings);
  const { absoluteTarget } = await locateTarget(root, locations, relativeTarget);

  if (locations.mode === 'page' && !locations.pageSourceRoot) warnings.push('未配置 output.features.pageSourceRoot，页面路径按命名模板直接拼接');
  if (locations.mode === 'module' && input.pagePath !== undefined) warnings.push('当前模式为 module，已忽略 pagePath');
  if (locations.mode === 'page' && (input.module !== undefined || input.feature !== undefined)) warnings.push('当前模式为 page，已忽略 module 与 feature');

  let baseContent: string | null = null;
  let action: FeatureAction = 'create';
  try {
    baseContent = await readFile(absoluteTarget, 'utf8');
    action = 'update';
    warnings.push('目标功能说明已存在，应用前请核对差异并确认整篇替换');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }

  const target = posix(locations.featuresDir, relativeTarget);
  const preview: FeaturePreview = {
    target,
    absoluteTarget,
    action,
    baseContent,
    nextContent: content,
    diffSummary: summarizeDiff(action, baseContent, content, target),
    mode: locations.mode,
    hash: '',
    warnings,
  };
  preview.hash = previewHash(preview);
  return preview;
}

function assertPreview(value: FeaturePreviewLike): FeaturePreview {
  const preview = value as FeaturePreview;
  if (!isRecord(preview)) throw new Error('功能说明预览无效，请重新预览');
  if (typeof preview.target !== 'string' || !preview.target || typeof preview.nextContent !== 'string') throw new Error('功能说明预览缺少目标路径或待写入内容，请重新预览');
  if (preview.action !== 'create' && preview.action !== 'update') throw new Error('功能说明预览的操作类型无效，请重新预览');
  if (typeof preview.hash !== 'string' || !preview.hash) throw new Error('功能说明预览缺少校验值，请重新预览');
  if (preview.baseContent !== null && typeof preview.baseContent !== 'string') throw new Error('功能说明预览的原始内容无效，请重新预览');
  if (previewHash(preview) !== preview.hash) throw new Error('功能说明预览内容已变化或不完整，请重新预览后再应用');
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

export async function applyFeature(root: string, value: FeaturePreviewLike, confirmed: boolean): Promise<FeatureApplyResult> {
  if (confirmed !== true) throw new Error('未经确认不写入功能说明：请先向用户展示差异并取得确认后重试');
  const preview = assertPreview(value);
  const locations = await readLocations(root);
  const relativeTarget = safeRelative(preview.target.replace(/\\/g, '/'), '功能说明相对路径');
  const prefix = `${locations.featuresDir}/`;
  if (!relativeTarget.startsWith(prefix)) throw new Error(`功能说明路径超出配置的范围：${preview.target}`);
  const withinFeatures = relativeTarget.slice(prefix.length);
  const { absoluteTarget } = await locateTarget(root, locations, withinFeatures);
  if (path.resolve(absoluteTarget) !== path.resolve(preview.absoluteTarget)) throw new Error('功能说明预览的目标路径与当前配置不一致，请重新预览');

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
