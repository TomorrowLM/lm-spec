import type { HostKind } from './contract.ts';
import { text } from './shared/process.ts';

export interface HostInfo {
  host: HostKind;
  sessionId?: string;
  evidence: string[];
}

/** Detect only explicit host markers; VS Code presence alone does not prove Copilot identity. */
export function detectHost(environment: Record<string, string | undefined> = process.env): HostInfo {
  const env = environment ?? {};
  const codexSession = text(env.CODEX_THREAD_ID);
  if (codexSession) return { host: 'codex', sessionId: codexSession, evidence: ['CODEX_THREAD_ID'] };

  const dshEvidence = ['DSH_SHELL', 'DSH_AGENT'].filter(name => text(env[name]));
  if (dshEvidence.length) {
    const sessionId = text(env.DSH_SESSION_ID);
    if (sessionId) dshEvidence.push('DSH_SESSION_ID');
    return { host: 'dsh', sessionId: sessionId || undefined, evidence: dshEvidence };
  }

  const vscodeEvidence = ['VSCODE_AGENT', 'VSCODE_IPC_HOOK_CLI'].filter(name => text(env[name]));
  if (text(env.TERM_PROGRAM) === 'vscode') vscodeEvidence.push('TERM_PROGRAM');
  if (vscodeEvidence.length) return { host: 'vscode-agent', evidence: vscodeEvidence };
  return { host: 'unknown', evidence: [] };
}
