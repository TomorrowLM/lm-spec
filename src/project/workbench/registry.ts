import { open, mkdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export interface RegisteredProject { root: string; name: string; lastSeenAt: string }
export interface ProjectRegistry { schemaVersion: 1; projects: RegisteredProject[] }

export function projectRegistryFile(environment: NodeJS.ProcessEnv = process.env): string {
  const home = environment.LM_SPEC_HOME || path.join(homedir(), '.lm-spec');
  return path.join(home, 'cache', 'projects.json');
}

export async function readProjectRegistry(environment: NodeJS.ProcessEnv = process.env): Promise<ProjectRegistry> {
  const file = projectRegistryFile(environment);
  try {
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || (parsed as any).schemaVersion !== 1 || !Array.isArray((parsed as any).projects)) {
      throw new Error(`项目索引格式无效：${file}`);
    }
    return parsed as ProjectRegistry;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: 1, projects: [] };
    throw error;
  }
}

async function acquireLock(file: string): Promise<() => Promise<void>> {
  const lock = `${file}.lock`;
  const deadline = Date.now() + 2500;
  while (true) {
    try {
      const handle = await open(lock, 'wx', 0o600);
      return async () => { await handle.close(); await rm(lock, { force: true }); };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const info = await stat(lock).catch(() => null);
      if (info && Date.now() - info.mtimeMs > 30_000) { await rm(lock, { force: true }); continue; }
      if (Date.now() >= deadline) throw new Error(`等待项目索引锁超时：${lock}`);
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
}

/** 在有效项目的 CLI 调用时更新本机工作区索引；不读取或保存 Agent 配置与项目内容。 */
export async function registerProject(root: string, environment: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  const canonicalRoot = await realpath(root);
  try { await stat(path.join(canonicalRoot, '.spec', 'config.yaml')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }

  const file = projectRegistryFile(environment);
  await mkdir(path.dirname(file), { recursive: true });
  const release = await acquireLock(file);
  try {
    const registry = await readProjectRegistry(environment);
    const entry: RegisteredProject = { root: canonicalRoot, name: path.basename(canonicalRoot), lastSeenAt: new Date().toISOString() };
    const existing = registry.projects.findIndex(item => item.root === canonicalRoot);
    if (existing < 0) registry.projects.push(entry);
    else registry.projects[existing] = entry;
    registry.projects.sort((a, b) => a.name.localeCompare(b.name) || a.root.localeCompare(b.root));
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    try {
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(`${JSON.stringify(registry, null, 2)}\n`, 'utf8'); }
      finally { await handle.close(); }
      await rename(temporary, file);
    } finally { await rm(temporary, { force: true }); }
    return true;
  } finally { await release(); }
}
