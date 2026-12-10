import type { AdapterKind, HostKind, AdapterCapabilities, AdapterOperation, AgentSession, DispatchRequest, ResumeRequest, ProcessOutcome, StartOutcome, BlockedOutcome, FailedOutcome, AdapterOutcome, CopilotLaunchRequest, CopilotLaunch, DshLaunchRequest, DshLaunch, LaunchHandle, CopilotAdapterOptions, DshAdapterOptions, AdapterOptions, AgentAdapter } from './types.ts';
import { operationLabels, copilotCapabilities, dshCapabilities, copilotResumeReason, text, sameWorkspace, delay, resolveCodeCommand, resolveDshCommand, quoteCmd, needsCmdShim, defaultSpawn, collectOutcome, defaultCopilotLaunch, defaultDshLaunch } from './process.ts';
export function createCopilotAdapter(options: CopilotAdapterOptions = {}): AgentAdapter {
  const launch = options.launch ?? defaultCopilotLaunch;
  const canResume = options.supportsResume === true;
  const capabilities: AdapterCapabilities = { ...copilotCapabilities, resume: canResume };
  const kind: AdapterKind = 'copilot';

  const guard = (operation: AdapterOperation): BlockedOutcome | null => {
    if (capabilities[operation]) return null;
    return {
      status: 'blocked',
      adapter: kind,
      reason: `Copilot 适配器不支持${operationLabels[operation]}，请改用人工确认或 DSH 适配器。`,
    };
  };

  const chatArgs = (files: string[] | undefined, prompt: string): string[] => {
    const args = ['chat', '--mode', 'agent', '--reuse-window'];
    for (const file of files ?? []) {
      const filePath = text(file);
      if (filePath) args.push('--add-file', filePath);
    }
    args.push(prompt);
    return args;
  };

  return {
    kind,
    capabilities,
    supports: (operation) => capabilities[operation],
    guard,
    async start(request) {
      const prompt = text(request.prompt);
      if (!prompt) return { status: 'failed', adapter: kind, reason: '任务简报为空，未启动 Copilot 聊天' };
      const command = resolveCodeCommand(options.command);
      const args = chatArgs(request.files, prompt);
      try {
        await launch({ command, args, workspaceRoot: request.workspaceRoot });
      } catch (error: any) {
        return { status: 'failed', adapter: kind, reason: `启动 Copilot 聊天失败：${error?.message ?? String(error)}`, command, args };
      }
      // code chat 返回成功只证明命令已送达 VS Code 主进程，拿不到聊天 ID，也不代表任务完成。
      return {
        status: 'started',
        adapter: kind,
        command,
        args,
        session: null,
        note: '命令送达 VS Code 即返回，聊天完成与否以 lm-spec task submit 回写的结构化结论为准。',
      };
    },
    async resume(request) {
      const session = request.session;
      if (!session) return { status: 'blocked', adapter: kind, reason: '原任务未记录 Copilot 会话，无法续接，请人工在原聊天中执行返工。' };
      if (session.kind !== 'copilot-chat') {
        return { status: 'blocked', adapter: kind, reason: `记录的会话类型是 ${session.kind || '未知'}，不是 Copilot 聊天，无法续接。`, session };
      }
      if (!text(session.id)) {
        return { status: 'blocked', adapter: kind, reason: '原 Copilot 聊天缺少可核验的会话 ID，无法确认会续接到原会话。', session };
      }
      const blocked = guard('resume');
      if (blocked) return { ...blocked, reason: copilotResumeReason, session };
      const prompt = text(request.prompt);
      if (!prompt) return { status: 'failed', adapter: kind, reason: '任务简报为空，未启动 Copilot 聊天' };
      const command = resolveCodeCommand(options.command);
      const args = chatArgs(request.files, prompt);
      try {
        await launch({ command, args, workspaceRoot: request.workspaceRoot });
      } catch (error: any) {
        return { status: 'failed', adapter: kind, reason: `续接 Copilot 聊天失败：${error?.message ?? String(error)}`, command, args };
      }
      return {
        status: 'started',
        adapter: kind,
        command,
        args,
        session,
        resumeVerified: true,
        note: '已按启用 supportsResume 的实测结论续接原聊天，仍需以 submit 回写判定结果。',
      };
    },
  };
}

