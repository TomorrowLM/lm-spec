import type { AdapterFactory, AdapterKind, AdapterOptions, AgentAdapter } from './contract.ts';
import { createCopilotAdapter } from './copilot/adapter.ts';
import { createDshAdapter } from './dsh/adapter.ts';
import { createCodexAdapter } from './codex/adapter.ts';

const factories = new Map<string, AdapterFactory>([
  ['copilot', options => createCopilotAdapter(options)],
  ['dsh', options => createDshAdapter(options)],
  ['codex', options => createCodexAdapter(options)],
]);

/** Register a host adapter from an embedding application. Existing keys require explicit replacement. */
export function registerAdapter(kind: AdapterKind, factory: AdapterFactory, options: { replace?: boolean } = {}): void {
  const key = kind.trim();
  if (!key) throw new Error('Agent 适配器名称不能为空');
  if (factories.has(key) && !options.replace) throw new Error(`Agent 适配器已注册：${key}`);
  factories.set(key, factory);
}

export function hasAdapter(kind: unknown): kind is string {
  return typeof kind === 'string' && factories.has(kind.trim());
}

export function adapterKinds(): string[] {
  return [...factories.keys()];
}

export function createAdapter(kind: string, options: AdapterOptions = {}): AgentAdapter {
  const factory = factories.get(kind.trim());
  if (!factory) throw new Error(`未知的 Agent 适配器：${String(kind)}；可用适配器：${adapterKinds().join('、')}`);
  return factory(options);
}
