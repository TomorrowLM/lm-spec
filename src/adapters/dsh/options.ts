import type { AdapterOptions } from '../contract.ts';
import type { LaunchHandle } from '../contract.ts';

export interface DshAdapterOptions extends AdapterOptions {
  command?: string;
  profile?: string;
  permissionMode?: string;
  launch?: (request: { command: string; args: string[]; input: string; workspaceRoot: string; env?: Record<string, string> }) => Promise<LaunchHandle>;
}

export function dshOptions(options: AdapterOptions = {}): DshAdapterOptions {
  return options as DshAdapterOptions;
}
