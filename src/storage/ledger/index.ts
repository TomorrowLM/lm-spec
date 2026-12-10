import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

import type { Ledger } from './types.ts';
export * from './types.ts';

export async function readLedger(filePath: string): Promise<Ledger> {
  const data: unknown = JSON.parse(await readFile(filePath, 'utf8'));
  if (!data || typeof data !== 'object' || ![1, 2].includes((data as Ledger).schemaVersion) || !Array.isArray((data as Ledger).nodes) || !Array.isArray((data as Ledger).tasks) || !Number.isInteger((data as Ledger).revision)) throw new Error('账本结构无效');
  const ledger = data as Ledger & { changeId?: string };
  if (!ledger.designId && ledger.changeId) ledger.designId = ledger.changeId;
  return ledger;
}

export async function writeLedger(filePath: string, ledger: Ledger): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(ledger, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    await rename(temporary, filePath);
  } finally { await rm(temporary, { force: true }); }
}
