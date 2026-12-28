import type { SubagentMessageRequest, SubagentMessageResult } from '../../contract.ts';
import { sameWorkspace } from '../../shared/process.ts';

/** Build a DSH-native message call for a verified child in this workspace. */
export function buildDshSubagentMessage(input: SubagentMessageRequest): SubagentMessageResult | null {
  const agent = input.session.id?.trim();
  if (input.session.kind !== 'dsh-subagent' || !agent || !sameWorkspace(input.session.workspaceRoot, input.workspaceRoot)) return null;
  const message = input.message.trim();
  if (!message) return null;
  return { status: 'message', adapter: 'dsh', tool: 'send_message', arguments: { agent, message } };
}
