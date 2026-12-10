import type { AdapterKind, HostKind, AdapterCapabilities, AdapterOperation, AgentSession, DispatchRequest, ResumeRequest, ProcessOutcome, StartOutcome, BlockedOutcome, FailedOutcome, AdapterOutcome, CopilotLaunchRequest, CopilotLaunch, DshLaunchRequest, DshLaunch, LaunchHandle, CopilotAdapterOptions, DshAdapterOptions, AdapterOptions, AgentAdapter } from './types.ts';
import { text } from './process.ts';
export interface HostInfo {
  host: HostKind;
  sessionId?: string;
  evidence: string[];
}

export function detectHost(environment: Record<string, string | undefined> = process.env): HostInfo {
  const env = environment ?? {};
  const evidence: string[] = [];
  for (const name of ['DSH_SHELL', 'DSH_AGENT']) {
    if (text(env[name])) evidence.push(name);
  }
  if (evidence.length > 0) {
    const sessionId = text(env.DSH_SESSION_ID);
    if (sessionId) evidence.push('DSH_SESSION_ID');
    return { host: 'dsh', sessionId: sessionId || undefined, evidence };
  }
  if (text(env.VSCODE_AGENT)) evidence.push('VSCODE_AGENT');
  if (text(env.VSCODE_IPC_HOOK_CLI)) evidence.push('VSCODE_IPC_HOOK_CLI');
  if (text(env.TERM_PROGRAM) === 'vscode') evidence.push('TERM_PROGRAM');
  if (evidence.length > 0) {
    // VS Code Agent 环境标识只能说明处在 VS Code 内，不能证明执行者是 Copilot，也拿不到聊天 ID。
    return { host: 'vscode-agent', evidence };
  }
  return { host: 'unknown', evidence: [] };
}

