import { readFile, realpath, writeFile } from 'node:fs/promises';
import { isAbsolute, relative, resolve } from 'node:path';
import type { Task } from '../storage/ledger/types.ts';

/** Append one rework version to the canonical task brief, idempotently. */
export async function appendTaskRework(root: string, task: Task, id: string, sequence: number, body: string): Promise<void> {
  if (!task.task?.trim()) throw new Error(`任务 ${task.id} 缺少任务文档路径，不能记录返工要求`);
  const workspace = await realpath(root);
  const target = resolve(workspace, task.task);
  const relativeTarget = relative(workspace, target);
  if (!relativeTarget || relativeTarget === '..' || relativeTarget.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(relativeTarget)) {
    throw new Error(`任务文档路径超出工作区：${task.task}`);
  }
  const realTarget = await realpath(target);
  const realRelative = relative(workspace, realTarget);
  if (!realRelative || realRelative === '..' || realRelative.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(realRelative)) {
    throw new Error(`任务文档路径超出工作区：${task.task}`);
  }
  const original = await readFile(realTarget, 'utf8');
  const marker = `### R${sequence} (${id})`;
  if (original.includes(marker)) return;

  const section = body.trim()
    .replace(/^# [^\r\n]*(?:\r?\n|$)/, '')
    .replace(/^## /gm, '#### ')
    .trim();
  const recordHeader = /^## 返工记录\s*$/m.test(original) ? '' : '\n\n## 返工记录\n';
  const addition = `${recordHeader}\n\n${marker}\n\n${section}\n`;
  await writeFile(realTarget, `${original.trimEnd()}${addition}`, 'utf8');
}
