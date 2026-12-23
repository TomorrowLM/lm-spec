import type { DesignContext } from '../documents/design/context.js';
import type { SessionRef, Task } from '../storage/ledger/types.js';
import { taskSession } from './state.js';
import type { AgentAdapter } from '../adapters/contract.js';
import { sameWorkspace } from '../adapters/shared/process.js';

export interface ReworkContext {
  session: SessionRef | undefined;
  kind: string;
  taskFile: string;
  maxAttempts: number;
}

/** Refuse to resume a historical session rooted in a different checkout. */
export function reworkWorkspaceMismatch(sessionWorkspaceRoot: unknown, currentWorkspaceRoot: string): string | undefined {
  if (sameWorkspace(sessionWorkspaceRoot, currentWorkspaceRoot)) return undefined;
  const recorded = typeof sessionWorkspaceRoot === 'string' && sessionWorkspaceRoot.trim() ? sessionWorkspaceRoot.trim() : '(未记录)';
  return `原任务会话工作区 ${recorded} 与当前项目工作区 ${currentWorkspaceRoot} 不一致，无法安全恢复`;
}

/** Resolve the task document and original session without starting another session. */
export function resolveReworkContext(context: DesignContext, task: Task): ReworkContext {
  const session = taskSession(task);
  const adapterBySession: Record<string, string> = {
    manual: 'manual',
    'dsh-headless': 'dsh',
    'dsh-subagent': 'dsh',
    'copilot-chat': 'copilot',
    'codex-exec': 'codex',
  };
  // A native child-session kind identifies the session, not the adapter. When
  // no explicit mapping exists, use the task's recorded executor for a new
  // session after the parent has confirmed the old child stopped.
  const kind = (session ? adapterBySession[session.kind] : undefined)
    ?? task.execution?.agent ?? task.executor ?? session?.kind ?? '';
  if (!task.task) throw new Error(`任务 ${task.id} 缺少任务文档路径`);
  const taskFile = task.task;
  const node = context.flow.nodes.find(item => item.id === task.nodeId);
  const maxAttempts = node?.maxAttempts ?? context.flow.defaults?.maxAttempts ?? 3;
  return { session, kind, taskFile, maxAttempts };
}

/** A spawned process is insufficient unless the host echoes the exact original session and workspace. */
export async function resumeOriginalSession(adapter: AgentAdapter, prompt: string, session: SessionRef, runId: string, currentWorkspaceRoot: string): Promise<{ confirmed: true } | { confirmed: false; reason: string }> {
  const sessionId = typeof session.sessionId === 'string' ? session.sessionId.trim() : '';
  const workspaceRoot = typeof session.workspaceRoot === 'string' ? session.workspaceRoot.trim() : '';
  if (!sessionId) return { confirmed: false, reason: '原会话没有可核验的会话 ID' };
  if (!workspaceRoot) return { confirmed: false, reason: '原会话没有记录工作区，无法核验续接位置' };
  const workspaceMismatch = reworkWorkspaceMismatch(workspaceRoot, currentWorkspaceRoot);
  if (workspaceMismatch) return { confirmed: false, reason: workspaceMismatch };
  if (!runId.trim()) return { confirmed: false, reason: '缺少本次返工运行 ID，无法安全提交结果' };
  let resume;
  try {
    resume = await adapter.resume({ workspaceRoot, prompt, runId,
      session: { kind: session.kind, id: sessionId, workspaceRoot } });
  } catch (error: any) {
    return { confirmed: false, reason: `Agent 适配器续接失败：${error?.message ?? String(error)}` };
  }
  const resumedSession = resume.status === 'started' ? resume.session : undefined;
  const sessionMatches = resumedSession?.kind === session.kind
    && resumedSession?.id?.trim() === sessionId
    && sameWorkspace(resumedSession?.workspaceRoot, workspaceRoot);
  if (resume.status !== 'started' || resume.resumeVerified !== true || !sessionMatches) {
    const reason = resume.status !== 'started'
      ? (resume.reason ?? '续接失败')
      : '适配器没有返回可核验的原会话及工作区续接结果';
    return { confirmed: false, reason };
  }
  return { confirmed: true };
}
