import type { SubagentMessageRequest, SubagentMessageResult } from '../../contract.ts';
import { sameWorkspace, text } from '../../shared/process.ts';

/** Build a VS Code Agent Host message call for a verified child session in this workspace. */
export function buildCopilotSubagentMessage(input: SubagentMessageRequest): SubagentMessageResult | null {
  const session = text(input.session.id);
  const message = text(input.message);
  if (input.session.kind !== 'copilot-chat' || !session || !sameWorkspace(input.session.workspaceRoot, input.workspaceRoot) || !message) return null;
  return {
    status: 'message', adapter: 'copilot', tool: 'send_message',
    arguments: { session, message, delivery: input.delivery ?? 'queue' },
  };
}
