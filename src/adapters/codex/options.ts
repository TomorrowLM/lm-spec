import type { AdapterOptions } from '../contract.ts';
import type { LaunchHandle } from '../contract.ts';

export interface CodexAdapterOptions extends AdapterOptions {
  command?: string;
  model?: string;
  profile?: string;
  sandbox?: string;
  launch?: (request: { command: string; args: string[]; workspaceRoot: string; input?: string }) => Promise<LaunchHandle & { sessionId?: Promise<string | undefined> }>;
}

export function codexOptions(options: AdapterOptions = {}): CodexAdapterOptions {
  return options as CodexAdapterOptions;
}
