import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { projectPath } from '../config/index.js';
import { refreshCache } from '../config/cache.js';
import { isRecord } from './selection.js';
import { exists, previewHash } from './preview-utils.js';
import type { InitPreview, InitPreviewInput, InitApplyResult } from './index.js';

function assertPreview(preview: InitPreviewInput): void {
  if (!isRecord(preview)) throw new Error('初始化预览无效，请重新预览');
  if (!Array.isArray(preview.files) || !Array.isArray(preview.directories) || !Array.isArray(preview.skipped) || !Array.isArray(preview.warnings)) throw new Error('初始化预览缺少文件、目录或未应用项，请重新预览');
  for (const file of preview.files) {
    if (!isRecord(file) || typeof file.path !== 'string' || typeof file.content !== 'string' || !['create', 'skip-existing', 'merge', 'overwrite'].includes(file.action ?? '')) throw new Error(`初始化预览中的 ${file?.path ?? '未知路径'} 记录不完整，请重新预览`);
    if ((file.action === 'merge' || file.action === 'overwrite') && typeof file.baseline !== 'string') throw new Error(`初始化预览中的 ${file.path} 缺少原文校验值，请重新预览`);
  }
  if (typeof preview.hash !== 'string' || !preview.hash) throw new Error('初始化预览缺少校验值，请重新预览');
  if (previewHash(preview) !== preview.hash) throw new Error('初始化预览已过期或内容变化，请重新预览后再应用');
}

/**
 * 写入 action 为 create / merge / overwrite 的文件与缺失目录。
 * create 用 wx 标志拒写已出现的目标；merge/overwrite 先校验原文基线，预览后被改动则中止。
 */
export async function applyInit(root: string, preview: InitPreview | InitPreviewInput): Promise<InitApplyResult> {
  assertPreview(preview);
  const directories = preview.directories ?? [];
  const skipped = preview.skipped ?? [];
  const created: string[] = [];
  const overwritten: string[] = [];
  const targets: { path: string; absolute: string; content: string }[] = [];
  for (const file of preview.files) {
    if (file.action !== 'create') continue;
    const absolute = await projectPath(root, file.path);
    if (await exists(absolute)) throw new Error(`目标文件在预览之后已出现，为避免覆盖既有内容未执行写入，请重新预览：${file.path}`);
    targets.push({ path: file.path, absolute, content: file.content });
  }
  for (const file of preview.files) {
    if (file.action !== 'merge' && file.action !== 'overwrite') continue;
    const absolute = await projectPath(root, file.path);
    if (!(await exists(absolute))) throw new Error(`目标文件在预览之后被移除，未执行写入，请重新预览：${file.path}`);
    if (await readFile(absolute, 'utf8') !== file.baseline) throw new Error(`${file.path} 在预览之后已变化，为避免覆盖未执行写入，请重新预览`);
    await writeFile(absolute, file.content, 'utf8');
    if (file.action === 'overwrite') overwritten.push(file.path);
  }
  const madeDirectories: string[] = [];
  for (const directory of directories) {
    const absolute = await projectPath(root, directory);
    await mkdir(absolute, { recursive: true });
    madeDirectories.push(directory);
  }
  for (const target of targets) {
    await mkdir(path.dirname(target.absolute), { recursive: true });
    try {
      await writeFile(target.absolute, target.content, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error(`目标文件在预览之后已出现，为避免覆盖既有内容未执行写入，请重新预览：${target.path}`, { cause: error });
      throw error;
    }
    created.push(target.path);
  }
  if (preview.sharedSkill?.files?.length) {
    const base = path.resolve(preview.sharedSkill.targetDir);
    for (const file of preview.sharedSkill.files) {
      const absolute = path.resolve(base, file.path);
      const relative = path.relative(base, absolute);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`公共技能文件路径越界：${file.path}`);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, file.content, 'utf8');
      created.push(`shared:${preview.sharedSkill.name}/${file.path}`);
    }
  }
  const cache = await refreshCache(root);
  created.push(cache.configPath, ...cache.flowPaths);
  const { establishInitialBaseline } = await import('../sync/bidirectional.js');
  if (await establishInitialBaseline(root)) created.push('.spec/sync-baseline.json');
  return { created, overwritten, directories: madeDirectories, skipped };
}
