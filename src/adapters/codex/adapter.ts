import type { AgentAdapter, AdapterKind, AdapterOperation, AdapterCapabilities, BlockedOutcome, DispatchRequest, ResumeRequest, AdapterOutcome, SubagentHandoffRequest, SubagentHandoffResult, UserInteractionOption, UserInteractionRequest } from '../contract.ts';
import { delay, sameWorkspace, text, withTimeout } from '../shared/process.ts';
import { codexOptions, type CodexAdapterOptions } from './options.ts';
import { launchCodex } from './launcher.ts';
import { appendAgentResourceContext, renderRunIdReminder } from '../../prompts/agent-context.ts';
import { renderCodexSubagentInstructions } from '../../prompts/agent-handoff.ts';
import { renderNativeInteractionQuestion, renderUserInteractionAnswerFormat } from '../../prompts/agent-interaction.ts';

const capabilities: AdapterCapabilities = { start: true, queryStatus: false, readResult: false, cancel: false, resume: true };
const operationLabels: Record<AdapterOperation, string> = { start: '启动任务', queryStatus: '查询状态', readResult: '读取结果', cancel: '取消执行', resume: '续接会话' };

export function createCodexAdapter(options: CodexAdapterOptions = codexOptions()): AgentAdapter {
  const kind: AdapterKind = 'codex';
  const command = text(options.command) || text(process.env.LM_SPEC_CODEX_CLI) || 'codex';
  const launch = options.launch ?? launchCodex;
  const userInteraction = {
    tool: 'request_user_input',
    limits: ['root-session-only', 'max-three-questions', 'two-to-three-options', 'select-confirm-only', 'unsupported-types-fallback'] as const,
    prepare(request: UserInteractionRequest) {
      if (!request.questions.length || request.questions.length > 3) return null;
      const questions: { id: string; header: string; question: string; options: { label: string; description: string }[] }[] = [];
      for (let index = 0; index < request.questions.length; index++) {
        const question = request.questions[index];
        if (question.type !== 'select' && question.type !== 'confirm') return null;
        const choices: UserInteractionOption[] = question.type === 'confirm'
          ? [{ value: 'true', label: '确认' }, { value: 'false', label: '不确认' }]
          : question.options ?? [];
        if (choices.length < 2 || choices.length > 3) return null;
        questions.push({
          id: question.id,
          header: question.label.slice(0, 12),
          question: renderNativeInteractionQuestion(request, question, index),
          options: choices.map(option => ({
            label: option.label,
            description: option.description ?? '',
          })),
        });
      }
      return {
        tool: 'request_user_input',
        arguments: { questions },
        answerFormat: renderUserInteractionAnswerFormat('codex'),
      };
    },
  };
  const commonArgs = (): string[] => [
    '--json',
    ...(text(options.model) ? ['--model', text(options.model)] : []),
    ...(text(options.profile) ? ['--profile', text(options.profile)] : []),
    ...(text(options.sandbox) ? ['--sandbox', text(options.sandbox)] : []),
  ];
  const guard = (operation: AdapterOperation): BlockedOutcome | null => capabilities[operation] ? null : {
    status: 'blocked', adapter: kind, reason: `Codex 适配器不支持${operationLabels[operation]}`,
  };
  return {
    kind, capabilities, supports: operation => capabilities[operation], guard,
    userInteraction,
    async prepareSubagentHandoff(request: SubagentHandoffRequest): Promise<SubagentHandoffResult> {
      // Codex handoff already passes the canonical brief in files; keep it out of prompt to avoid duplicating child context.
      const prompt = appendAgentResourceContext(request.prompt, request.resourceContext);
      return {
        status: 'handoff', adapter: kind, tool: 'codex-native-subagent',
        arguments: { prompt, label: request.label, ...(request.nodeId ? { nodeId: request.nodeId } : { taskId: request.taskId }), designId: request.designId, runId: request.runId, workspaceRoot: request.workspaceRoot, files: request.files ?? [] },
        instructions: renderCodexSubagentInstructions({ ...request, missingSkills: request.resourceContext.missingSkills }),
        metadata: {
          skills: request.resourceContext.skills.map(item => ({ name: item.name, path: item.path })),
          mcps: request.resourceContext.mcps.map(item => ({ server: item.server, tools: item.tools ?? [], required: item.required ?? false })),
          missingSkills: request.resourceContext.missingSkills,
        },
      };
    },
    async start(request: DispatchRequest): Promise<AdapterOutcome> {
      const prompt = text(appendAgentResourceContext(request.prompt, request.resourceContext));
      if (!prompt) return { status: 'failed', adapter: kind, reason: '任务简报为空，未启动 Codex' };
      const args = ['exec', ...commonArgs(), '--cd', request.workspaceRoot, '-'];
      try {
        const handle = await launch({ command, args, workspaceRoot: request.workspaceRoot, input: prompt });
        const id = await Promise.race([handle.sessionId ?? Promise.resolve(undefined), delay(5000).then(() => undefined)]);
        return { status: 'started', adapter: kind, command, args,
          session: { kind: 'codex-exec', ...(id ? { id } : {}), workspaceRoot: request.workspaceRoot },
          pid: handle.pid, finished: handle.finished,
          ...(!id ? { note: 'Codex 已启动，但暂未从 JSONL 事件中取得 thread_id；本次运行不能自动续接。' } : {}) };
      } catch (error: any) {
        return { status: 'failed', adapter: kind, reason: `启动 Codex 失败：${error?.message ?? String(error)}`, command, args };
      }
    },
    async resume(request: ResumeRequest): Promise<AdapterOutcome> {
      const session = request.session;
      if (!session || session.kind !== 'codex-exec' || !text(session.id) || !text(request.runId)) {
        return { status: 'blocked', adapter: kind, reason: '原 Codex 执行没有可核验的 thread_id，无法续接；CLI 不会自动创建替代会话。', ...(session ? { session } : {}) };
      }
      if (!sameWorkspace(session.workspaceRoot, request.workspaceRoot)) {
        return { status: 'blocked', adapter: kind, reason: '原 Codex 会话所属工作区与当前工作区不一致，不能安全续接。', session };
      }
      const prompt = text(request.prompt);
      if (!prompt) return { status: 'failed', adapter: kind, reason: '返工简报为空，未续接 Codex 会话' };
      const sessionId = text(session.id);
      const args = ['exec', 'resume', '--json', ...(text(options.model) ? ['--model', text(options.model)] : []), sessionId, '-'];
      try {
        const handle = await launch({ command, args, workspaceRoot: request.workspaceRoot, input: renderRunIdReminder(prompt, text(request.runId)) });
        const resumedId = await withTimeout(handle.sessionId, 5_000);
        if (!resumedId || resumedId !== sessionId) {
          handle.terminate?.();
          return {
            status: 'blocked', adapter: kind,
            reason: !resumedId
              ? 'Codex 未通过 thread.started 事件确认原会话 ID，已终止未确认进程。'
              : `Codex 回报的 thread_id ${resumedId} 与原会话 ${sessionId} 不一致，已终止未确认进程。`,
            session,
          };
        }
        return { status: 'started', adapter: kind, command, args, session, pid: handle.pid, finished: handle.finished, resumeVerified: true };
      } catch (error: any) {
        return { status: 'failed', adapter: kind, reason: `续接 Codex 会话失败：${error?.message ?? String(error)}`, command, args };
      }
    },
  };
}
