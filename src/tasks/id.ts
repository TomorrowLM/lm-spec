import { randomUUID } from 'node:crypto';
import type { Ledger } from '../storage/ledger/types.js';

export function nextTaskId(ledger: Ledger): string {
  const used = new Set(ledger.tasks.map(task => task.id));
  for (let index = 1; index < 10000; index++) {
    const candidate = `task-${String(index).padStart(4, '0')}`;
    if (!used.has(candidate)) return candidate;
  }
  return `task-${randomUUID().slice(0, 8)}`;
}

