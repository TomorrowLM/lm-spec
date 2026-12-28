import type { AgentAdapter, AdapterKind, AdapterOperation, AdapterCapabilities, BlockedOutcome, DispatchRequest, ResumeRequest, AdapterOutcome, SubagentHandoffRequest, SubagentHandoffResult, UserInteractionRequest } from '../contract.ts';
import { sameWorkspace, text, withTimeout } from '../shared/process.ts';
import { dshOptions, type DshAdapterOptions } from './options.ts';
import { launchDsh, resolveDshCommand } from './launcher.ts';
import { buildDshTaskSubagentHandoff } from './hooks/subagent-handoff.ts';
import { buildDshSubagentMessage } from './hooks/subagent-message.ts';
import { renderNativeInteractionQuestion, renderUserInteractionAnswerFormat } from '../../prompts/agent-interaction.ts';

const capabilities: AdapterCapabilities = { start: true, queryStatus: true, readResult: true, cancel: false, resume: true };
const operationLabels: Record<AdapterOperation, string> = { start: '启动任务', queryStatus: '查询状态', readResult: '读取结果', cancel: '取消执行', resume: '续接会话' };

export function createDshAdapter(rawOptions: DshAdapterOptions = dshOptions()): AgentAdapter {
  const options = rawOptions;
  const kind: AdapterKind = 'dsh';
  const profile = text(options.profile) || 'headless';
  const permissionMode = text(options.permissionMode);
  const launch = options.launch ?? launchDsh;
  const userInteraction = {
    tool: 'ask_user_question',
    limits: ['root-session-only', 'required-follow-up'] as const,
    prepare(request: UserInteractionRequest) {
      if (!request.questions.length) return null;
      return {
        tool: 'ask_user_question',
        arguments: {
          questions: request.questions.map((question, index) => ({
            id: question.id,
            header: question.label.slice(0, 12),
            question: renderNativeInteractionQuestion(request, question, index),
            ...(question.options?.length ? {
              options: question.options.map(option => ({
                label: option.label,
                ...(option.description ? { description: option.description } : {}),
              })),
            } : {}),
            ...(question.type === 'multiSelect' ? { multi_select: true } : {}),
          })),
        },
        answerFormat: renderUserInteractionAnswerFormat('dsh'),
      };
    },
  };
  const args = (sessionId?: string): string[] => ['--profile', profile, '--json', ...(text(sessionId) ? ['--session-id', text(sessionId)] : []), '-'];
  const guard = (operation: AdapterOperation): BlockedOutcome | null => capabilities[operation] ? null : {
    status: 'blocked', adapter: kind,
    reason: `DSH 适配器不支持${operationLabels[operation]}；请在宿主侧人工处理。`,
  };
  const launchRequest = async (request: DispatchRequest, expectedSessionId?: string, expectedSession?: ResumeRequest['session']): Promise<AdapterOutcome> => {
    const prompt = text(request.prompt);
    if (!prompt) return { status: 'failed', adapter: kind, reason: '任务简报为空，未启动 DSH 会话' };
    const command = resolveDshCommand(options.command);
    const launchArgs = args(expectedSessionId);
    try {
      const result = await launch({ command, args: launchArgs, input: prompt, workspaceRoot: request.workspaceRoot,
        ...(permissionMode ? { env: { DSH_PERMISSION_MODE: permissionMode } } : {}) });
      const [observedId, observedWorkspace] = await Promise.all([
        withTimeout(result.sessionId, 5_000),
        withTimeout(result.sessionWorkspaceRoot, 5_000),
      ]);
      if (expectedSessionId) {
        if (!observedId || observedId !== expectedSessionId || !observedWorkspace || !sameWorkspace(observedWorkspace, request.workspaceRoot)) {
          result.terminate?.();
          return {
            status: 'blocked', adapter: kind,
            reason: !observedId
              ? 'DSH 未通过 JSONL session 事件确认原会话 ID，已终止未确认进程。'
              : observedId !== expectedSessionId
                ? `DSH 回报的会话 ID ${observedId} 与原会话 ${expectedSessionId} 不一致，已终止未确认进程。`
                : 'DSH 回报的工作区与原会话记录不一致，已终止未确认进程。',
            ...(expectedSession ? { session: expectedSession } : {}),
          };
        }
      } else if (observedWorkspace && !sameWorkspace(observedWorkspace, request.workspaceRoot)) {
        result.terminate?.();
        return { status: 'failed', adapter: kind, reason: 'DSH 回报的工作区与请求工作区不一致，已终止进程。', command, args: launchArgs };
      }
      return { status: 'started', adapter: kind, command, args: launchArgs, input: prompt,
        pid: result.pid, finished: result.finished,
        session: { kind: 'dsh-headless', ...(observedId ? { id: observedId } : expectedSessionId ? { id: expectedSessionId } : {}), workspaceRoot: request.workspaceRoot } };
    } catch (error: any) {
      return { status: 'failed', adapter: kind, reason: `${expectedSessionId ? '续接' : '启动'} DSH 会话失败：${error?.message ?? String(error)}`, command, args: launchArgs };
    }
  };
  return {
    kind, capabilities, supports: operation => capabilities[operation], guard,
    userInteraction,
    start: request => launchRequest(request),
    async resume(request: ResumeRequest): Promise<AdapterOutcome> {
      const session = request.session;
      if (!session || session.kind !== 'dsh-headless' || !text(session.id) || !text(request.runId)) {
        return { status: 'blocked', adapter: kind, reason: '原 DSH headless 会话缺少可核验的会话 ID，CLI 不会新建会话替代。', ...(session ? { session } : {}) };
      }
      if (!sameWorkspace(session.workspaceRoot, request.workspaceRoot)) {
        return { status: 'blocked', adapter: kind, reason: '原会话所属工作区与当前工作区不一致，不能安全续接。', session };
      }
      const result = await launchRequest({ ...request, prompt: `${request.prompt}\n\n本次 lm-spec 运行 ID：${request.runId}。提交任务结果时必须使用这个 --run-id，不能使用历史运行 ID。` }, session.id, session);
      return result.status === 'started' ? { ...result, session, resumeVerified: true } : result;
    },
    async prepareSubagentHandoff(request: SubagentHandoffRequest): Promise<SubagentHandoffResult> {
      return buildDshTaskSubagentHandoff(request);
    },
    async prepareSubagentMessage(request) {
      return buildDshSubagentMessage(request);
    },
  };
}
