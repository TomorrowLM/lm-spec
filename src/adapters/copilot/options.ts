import type { AdapterOptions } from '../contract.ts';

export interface CopilotAdapterOptions extends AdapterOptions {
  command?: string;
  launch?: (request: { command: string; args: string[]; workspaceRoot: string }) => Promise<{ pid?: number }>;
}

export function copilotOptions(options: AdapterOptions = {}): CopilotAdapterOptions {
  return options as CopilotAdapterOptions;
}
