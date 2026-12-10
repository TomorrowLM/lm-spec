import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { packageRoot, projectPath, validName, type PlainObject } from '../../project/config/index.js';

/**
 * 内置文档模板，文件名即模板名（assets/templates/<name>.md）。
 * requirements / design / plan 对应流程 YAML 中 outputs[].template 的声明；
 * rework / evidence / feature 由返工文档、节点证据与功能说明同步使用。
 * 项目可在 config.templates.dir（默认 .spec/templates）放同名文件覆盖。
 */
export const BUILTIN_TEMPLATES = ['requirements', 'design', 'plan', 'rework', 'evidence', 'feature'] as const;

/** 初始化时随项目落地的模板清单，便于按需定制。 */
export const BUILTIN_TEMPLATE_NAMES: string[] = [...BUILTIN_TEMPLATES];

export function isBuiltinTemplate(name: unknown): name is string {
  return typeof name === 'string' && (BUILTIN_TEMPLATES as readonly string[]).includes(name);
}

export function builtinTemplatePath(name: string): string {
  if (!isBuiltinTemplate(name)) throw new Error(`未知模板名称：${name}；可用模板为 ${BUILTIN_TEMPLATE_NAMES.join('、')}`);
  return path.join(packageRoot, 'assets', 'templates', `${name}.md`);
}

/** 项目内模板路径；目录由 config.templates.dir 决定，默认 .spec/templates。 */
export function projectTemplatePath(root: string, templatesDir: string, name: string): Promise<string> {
  validName(name, '模板名称');
  const dir = templatesDir.replace(/\\/g, '/').replace(/\/+$/, '') || '.spec/templates';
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
  validName(name, '模板名称');
  const projectFile = await projectTemplatePath(root, templatesDir, name);
  const fromProject = await readIfExists(projectFile);
  if (fromProject !== null) return { content: fromProject, source: `${templatesDir}/${name}.md` };
  if (!isBuiltinTemplate(name)) return null;
  const fromBuiltin = await readIfExists(builtinTemplatePath(name));
  if (fromBuiltin === null) return null;
  return { content: fromBuiltin, source: `lm-spec 内置 ${name}.md` };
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
