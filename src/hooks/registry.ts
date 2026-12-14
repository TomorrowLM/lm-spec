import type { LifecycleEvent, LifecycleHookFailure, LifecycleListener } from './lifecycle.ts';

const listeners = new Set<LifecycleListener>();

/** Subscribe to committed lm-spec lifecycle events. The returned function removes the listener. */
export function onLifecycle(listener: LifecycleListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function hasLifecycleListeners(): boolean {
  return listeners.size > 0;
}

/** Run all subscribers; one failing subscriber does not block the others or undo the ledger. */
export async function emitLifecycle(event: LifecycleEvent): Promise<LifecycleHookFailure[]> {
  const results = await Promise.allSettled([...listeners].map(listener => listener(event)));
  return results.filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map(result => ({ event, error: result.reason }));
}
