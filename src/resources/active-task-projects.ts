import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

function registryDirectory(): string {
  const home = process.env.LM_SPEC_HOME || path.join(homedir(), '.lm-spec');
  return path.join(home, 'active-task-projects');
}

function registryFile(root: string): string {
  const normalizedRoot = path.resolve(root);
  const keyInput = process.platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot;
  const key = createHash('sha256').update(keyInput).digest('hex');
  return path.join(registryDirectory(), `${key}.json`);
}

/** Register a project so the user-level Stop hook can find its task ledger across workspaces. */
export async function registerActiveTaskProject(root: string): Promise<void> {
  const normalizedRoot = path.resolve(root);
  const directory = registryDirectory();
  await mkdir(directory, { recursive: true });
  const file = registryFile(normalizedRoot);
  const temporaryFile = `${file}.${process.pid}.tmp`;
  await writeFile(temporaryFile, `${JSON.stringify({ root: normalizedRoot })}\n`, 'utf8');
  await rename(temporaryFile, file);
}

/** Remove a project after every task in its ledgers has been reviewed. */
export async function unregisterActiveTaskProject(root: string): Promise<void> {
  await unlink(registryFile(root)).catch(error => {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  });
}

