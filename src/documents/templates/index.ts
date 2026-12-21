import { readFile, readdir } from 'node:fs/promises';
import type { Dirent } from 'node:fs';
import path from 'node:path';
import { packageRoot, projectPath, type PlainObject } from '../../project/config/index.js';

/**
 * 内置文档模板都按流程命名空间组织，避免不同流程共用同一份骨架。
 * 项目可在 config.templates.dir（默认 .spec/templates）下按模板 ID 放置同名文件覆盖。
 */
export const BUILTIN_FLOW_TEMPLATE_NAMES = [
  'standard/requirements', 'standard/design', 'standard/plan', 'standard/design-plan',
  'standard/task-result', 'standard/review', 'standard/verification', 'standard/evidence', 'standard/rework', 'standard/delivery',
  'bugfix/bug-record',
  'front-end/feature-design', 'front-end/implementation-plan', 'front-end/task-result', 'front-end/review', 'front-end/verification', 'front-end/evidence', 'front-end/rework',
  'guide/README', 'guide/glossary', 'guide/capability', 'guide/scenario',
] as const;
export const BUILTIN_TEMPLATES = [...BUILTIN_FLOW_TEMPLATE_NAMES] as const;

/** 内置模板 ID 清单；init 会结合所选流程筛选流程级模板。 */
export const BUILTIN_TEMPLATE_NAMES: string[] = [...BUILTIN_TEMPLATES];
const BUILTIN_TEMPLATE_SET = new Set<string>(BUILTIN_TEMPLATES);

function normalizeTemplatesDir(templatesDir: string): string {
  return templatesDir.replace(/\\/g, '/').replace(/\/+$/, '') || '.spec/templates';
}

/** 模板 ID 是模板目录下的相对路径；只允许安全的文件名片段和正斜杠分层。 */
export function validTemplateId(name: unknown, label = '模板 ID'): asserts name is string {
  if (typeof name !== 'string' || !name || name.includes('\\') || name.includes('\0') || path.posix.isAbsolute(name)) {
    throw new Error(`${label}无效`);
  }
  const segments = name.split('/');
  if (segments.some(segment => !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(segment) || segment === '..')) {
    throw new Error(`${label}无效：${name}`);
  }
}

export function isBuiltinTemplate(name: unknown): name is string {
  return typeof name === 'string' && BUILTIN_TEMPLATE_SET.has(name);
}

export function builtinTemplatePath(name: string): string {
  validTemplateId(name, '模板名称');
  if (!isBuiltinTemplate(name)) throw new Error(`未知模板名称：${name}；可用模板为 ${BUILTIN_TEMPLATE_NAMES.join('、')}`);
  return path.join(packageRoot, 'assets', 'templates', ...name.split('/')) + '.md';
}

/** 项目内模板路径；模板 ID 可带流程命名空间，目录由 config.templates.dir 决定。 */
export function projectTemplatePath(root: string, templatesDir: string, name: string): Promise<string> {
  validTemplateId(name, '模板名称');
  const dir = normalizeTemplatesDir(templatesDir);
  return projectPath(root, path.posix.join(dir, `${name}.md`));
}

async function readIfExists(file: string): Promise<string | null> {
  try { return await readFile(file, 'utf8'); }
  catch (error: any) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return null;
    throw new Error(`无法读取模板文件 ${file}: ${error.message}`);
  }
}

/**
 * 按 §5.1 覆盖优先级解析模板：项目同名文件优先，缺失时回退内置版本。
 * 两者都不存在时返回 null，由调用方决定是降级为无模板骨架还是报错。
 */
export async function resolveTemplate(root: string, templatesDir: string, name: string): Promise<{ content: string; source: string } | null> {
  validTemplateId(name, '模板名称');
  const projectFile = await projectTemplatePath(root, templatesDir, name);
  const fromProject = await readIfExists(projectFile);
  if (fromProject !== null) return { content: fromProject, source: `${normalizeTemplatesDir(templatesDir)}/${name}.md` };
  if (!isBuiltinTemplate(name)) return null;
  const fromBuiltin = await readIfExists(builtinTemplatePath(name));
  if (fromBuiltin === null) return null;
  return { content: fromBuiltin, source: `lm-spec 内置 ${name}.md` };
}

async function markdownTemplateNames(directory: string, prefix = ''): Promise<string[]> {
  let entries: Dirent[];
  try { entries = await readdir(directory, { withFileTypes: true }); }
  catch (error: any) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return [];
    throw error;
  }
  const names: string[] = [];
  for (const entry of entries) {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) names.push(...await markdownTemplateNames(path.join(directory, entry.name), relative));
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      const name = relative.slice(0, -3);
      try { validTemplateId(name); names.push(name); } catch { /* 忽略不安全或非模板文件名 */ }
    }
  }
  return names;
}

/** 返回内置模板与项目新增模板的并集，名称使用相对于 templates.dir 的路径。 */
export async function listTemplateNames(root: string, templatesDir: string): Promise<string[]> {
  const projectDirectory = await projectPath(root, normalizeTemplatesDir(templatesDir));
  const projectNames = await markdownTemplateNames(projectDirectory);
  return [...new Set([...BUILTIN_TEMPLATE_NAMES, ...projectNames])].sort((a, b) => a.localeCompare(b));
}

/**
 * 渲染模板骨架。只替换已知变量，未知占位符原样保留，
 * 便于用户在模板里自行补充字段而不导致命令失败；返回值同时给出未替换的占位符。
 */
export function renderTemplate(content: string, variables: PlainObject): { text: string; unresolved: string[] } {
  const unresolved = new Set<string>();
  const aliases: Record<string, string> = { changeId: 'designId', changeDir: 'designDir', changeTitle: 'designTitle', changesDir: 'designsDir', designId: 'changeId', designDir: 'changeDir', designTitle: 'changeTitle', designsDir: 'changesDir' };
  const text = content.replace(/\{([a-zA-Z_][\w]*)\}/g, (match, name: string) => {
    const found = variables[name] ?? variables[aliases[name]];
    if (typeof found === 'string') return found;
    unresolved.add(name);
    return match;
  });
  return { text, unresolved: [...unresolved] };
}
