import type { DesignContext } from '../documents/design/context.js';
import { reworkPath } from '../documents/design/context.js';
import type { SessionRef, Task } from '../storage/ledger/types.js';
import { taskReworkCount, taskSession } from '../controller/operations.js';
import type { AgentAdapter } from '../adapters/types.js';

export interface ReworkContext {
  session: SessionRef | undefined;
  kind: string;
  reworkFile: string;
  maxAttempts: number;
}

/** Resolve the original task session and rework document without starting another session. */
export function resolveReworkContext(context: DesignContext, task: Task): ReworkContext {
  const session = taskSession(task);
  const kind = session?.kind === 'dsh-headless' ? 'dsh' : session?.kind === 'copilot-chat' ? 'copilot' : session?.kind ?? task.execution?.agent ?? task.executor ?? '';
  const reworkFile = task.reworks?.find(item => item.id === task.currentRework)?.task ?? task.iterations?.at(-1)?.reworkFile ?? reworkPath(context, task.id, taskReworkCount(task));
  const node = context.flow.nodes.find(item => item.id === task.nodeId);
  const maxAttempts = node?.maxAttempts ?? context.flow.defaults?.maxAttempts ?? 3;
  return { session, kind, reworkFile, maxAttempts };
}

/** A started adapter is insufficient unless it confirms the same original session. */
export async function resumeOriginalSession(adapter: AgentAdapter, root: string, prompt: string, session: SessionRef): Promise<{ confirmed: true } | { confirmed: false; reason: string }> {
  const resume = await adapter.resume({ workspaceRoot: root, prompt, session: { kind: session.kind, id: session.sessionId, workspaceRoot: root } });
  const resumedSession = resume.status === 'started' ? resume.session : undefined;
  const sessionMatches = resumedSession?.kind === session.kind
    && resumedSession?.id?.trim() === session.sessionId?.trim();
  if (resume.status !== 'started' || resume.resumeVerified !== true || !sessionMatches) {
    const reason = resume.status !== 'started'
      ? (resume.reason ?? '续接失败')
      : '适配器已启动，但没有返回可核验的原会话续接结果';
    return { confirmed: false, reason };
  }
  return { confirmed: true };
}
