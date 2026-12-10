import { access } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import type { InitPreviewInput } from './index.js';

export async function exists(absolute: string): Promise<boolean> {
  try {
    await access(absolute);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

export function previewHash(preview: InitPreviewInput): string {
  return digest({ files: preview.files, directories: preview.directories ?? [], skipped: preview.skipped ?? [], warnings: preview.warnings ?? [], sharedSkill: preview.sharedSkill ?? null });
}

