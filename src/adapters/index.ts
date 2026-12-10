export * from './types.ts';
export * from './copilot.ts';
export * from './dsh.ts';
export * from './host.ts';
import type { AdapterOptions, AgentAdapter, CopilotAdapterOptions, DshAdapterOptions } from './types.ts';
import { createCopilotAdapter } from './copilot.ts';
import { createDshAdapter } from './dsh.ts';
export function createAdapter(kind: string, options: AdapterOptions = {}): AgentAdapter {
  if (kind === 'copilot') return createCopilotAdapter(options as CopilotAdapterOptions);
  if (kind === 'dsh') return createDshAdapter(options as DshAdapterOptions);
  throw new Error(`未知的 Agent 类型：${String(kind)}，可选值为 copilot 或 dsh`);
}
