import type { AdapterOptions } from '../contract.ts';

export interface CopilotAdapterOptions extends AdapterOptions {
  command?: string;
  /** 本机 VS Code profile；应通过 user.yaml 覆盖，不放入团队默认配置。 */
  profile?: string;
  launch?: (request: { command: string; args: string[]; workspaceRoot: string }) => Promise<{ pid?: number }>;
}

export function copilotOptions(options: AdapterOptions = {}): CopilotAdapterOptions {
  return options as CopilotAdapterOptions;
}
