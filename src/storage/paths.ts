import { mkdir, realpath } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export function inside(root: string, value: string): string {
  const target = resolve(root, value);
  const rel = relative(root, target);
  if (!rel || rel === '..' || rel.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(rel)) throw new Error('路径超出工作区范围');
  return target;
}

export async function safeParent(root: string, target: string): Promise<void> {
  let existing = dirname(target);
  for (;;) {
    try { const real = await realpath(existing); inside(root, join(real, '__path_check__')); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = dirname(existing);
      if (parent === existing) throw new Error('无法在工作区内定位父目录');
      existing = parent;
    }
  }
  await mkdir(dirname(target), { recursive: true });
  const real = await realpath(dirname(target));
  inside(root, join(real, '__path_check__'));
}

