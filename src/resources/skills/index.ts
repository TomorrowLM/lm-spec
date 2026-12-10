import { readFile, readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { isFile, isDirectory } from '../fs.js';
import type { ResourceProbe, SkillHit, SkillScope } from '../types.js';

/** 公共技能目录：用户级 .agents/skills，可用 LM_SPEC_SHARED_SKILLS 覆盖。 */
export function sharedSkillsRoot(environment: NodeJS.ProcessEnv = process.env): string {
  return environment.LM_SPEC_SHARED_SKILLS || path.join(homedir(), '.agents', 'skills');
}

export function projectSkillsRoot(root: string): string {
  return path.join(root, '.agents', 'skills');
}

export async function findSkill(root: string, name: string, searched: ResourceProbe['searched']): Promise<SkillHit[]> {
  const hits: SkillHit[] = [];
  const locations: { scope: SkillScope; dir: string; display: string }[] = [
    { scope: 'project', dir: projectSkillsRoot(root), display: '.agents/skills' },
    { scope: 'shared', dir: sharedSkillsRoot(), display: sharedSkillsRoot() },
  ];
  for (const location of locations) {
    const file = path.join(location.dir, name, 'SKILL.md');
    const present = await isFile(file);
    searched.push({ kind: 'skill', location: `${location.display}/${name}/SKILL.md`, exists: present });
    if (present) hits.push({ name, scope: location.scope, file, display: `${location.display}/${name}/SKILL.md` });
  }
  return hits;
}

/** 列出公共目录里可复制的技能，供缺失时提示"可从本地公共目录安装"。 */
export async function listSharedSkills(): Promise<string[]> {
  const dir = sharedSkillsRoot();
  if (!(await isDirectory(dir))) return [];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const names: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (await isFile(path.join(dir, entry.name, 'SKILL.md'))) names.push(entry.name);
    }
    return names.sort();
  } catch {
    return [];
  }
}

/** 技能目录里不参与复制的系统垃圾文件。 */
const IGNORED_SKILL_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

/** 递归收集目录内文件；跳过符号链接，避免复制到工作区之外的内容。 */
async function walkFiles(directory: string, prefix: string, files: SkillSourceFile[]): Promise<void> {
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    if (IGNORED_SKILL_FILES.has(entry.name)) continue;
    const absolute = path.join(directory, entry.name);
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) { await walkFiles(absolute, relative, files); continue; }
    if (!entry.isFile()) continue;
    files.push({ relative, content: await readFile(absolute, 'utf8') });
  }
}

/**
 * 读取一个技能目录的全部文件，返回相对目标目录的正斜杠路径与内容。
 * 只读不写，供 init 生成待创建文件清单；已存在的目标由调用方跳过。
 */
export interface SkillSourceFile {
  /** 相对技能目录的正斜杠路径，例如 SKILL.md 或 scripts/run.mjs。 */
  relative: string;
  content: string;
}

export async function copySkillFiles(sourceDir: string): Promise<SkillSourceFile[]> {
  const files: SkillSourceFile[] = [];
  await walkFiles(sourceDir, '', files);
  return files;
}

/** 已知的技能来源仓库；目录布局为 <技能名>/SKILL.md，嵌套技能按子路径查找。 */
export interface SkillSource {
  id: string;
  url: string;
  display: string;
}

export function skillSources(environment: NodeJS.ProcessEnv = process.env): SkillSource[] {
  const sources: SkillSource[] = [
    { id: 'lm-skill', url: 'https://github.com/TomorrowLM/lm-skill.git', display: 'TomorrowLM/lm-skill' },
  ];
  const extra = environment.LM_SPEC_SKILL_SOURCE;
  if (extra) sources.unshift({ id: 'custom', url: extra, display: extra });
  return sources;
}

/** 在已取得的来源仓库工作树里定位技能目录：先查顶层，再查一层子目录。 */
export async function locateSkillInSource(checkout: string, name: string): Promise<string | null> {
  const direct = path.join(checkout, name);
  if (await isFile(path.join(direct, 'SKILL.md'))) return direct;
  let entries;
  try {
    entries = await readdir(checkout, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const nested = path.join(checkout, entry.name, name);
    if (await isFile(path.join(nested, 'SKILL.md'))) return nested;
  }
  return null;
}
