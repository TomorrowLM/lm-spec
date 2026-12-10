import type { AdapterKind, HostKind, AdapterCapabilities, AdapterOperation, AgentSession, DispatchRequest, ResumeRequest, ProcessOutcome, StartOutcome, BlockedOutcome, FailedOutcome, AdapterOutcome, CopilotLaunchRequest, CopilotLaunch, DshLaunchRequest, DshLaunch, LaunchHandle, CopilotAdapterOptions, DshAdapterOptions, AdapterOptions, AgentAdapter } from './types.ts';
import { operationLabels, copilotCapabilities, dshCapabilities, copilotResumeReason, text, sameWorkspace, delay, resolveCodeCommand, resolveDshCommand, quoteCmd, needsCmdShim, defaultSpawn, collectOutcome, defaultCopilotLaunch, defaultDshLaunch } from './process.ts';
export function createDshAdapter(options: DshAdapterOptions = {}): AgentAdapter {
  const launch = options.launch ?? defaultDshLaunch;
  const profile = text(options.profile) || 'headless';
  const permissionMode = text(options.permissionMode);
  const launchEnv = permissionMode ? { DSH_PERMISSION_MODE: permissionMode } : undefined;
  const kind: AdapterKind = 'dsh';

  const guard = (operation: AdapterOperation): BlockedOutcome | null => {
    if (dshCapabilities[operation]) return null;
    return {
      status: 'blocked',
      adapter: kind,
      reason: `DSH 适配器不支持${operationLabels[operation]}，请在宿主侧人工中止该会话。`,
    };
  };

  const buildArgs = (sessionId?: string): string[] => {
    const args = ['--profile', profile, '--json'];
    const id = text(sessionId);
    if (id) args.push('--session-id', id);
    args.push('-');
    return args;
  };

  return {
    kind,
    capabilities: dshCapabilities,
    supports: (operation) => dshCapabilities[operation],
    guard,
    async start(request) {
      const prompt = text(request.prompt);
      if (!prompt) return { status: 'failed', adapter: kind, reason: '任务简报为空，未启动 DSH 会话' };
      const command = resolveDshCommand(options.command);
      const args = buildArgs();
      const workspaceRoot = request.workspaceRoot;
      try {
        const handle = await launch({ command, args, input: prompt, workspaceRoot, env: launchEnv });
        return {
          status: 'started',
          adapter: kind,
          command,
          args,
          input: prompt,
          pid: handle?.pid,
          finished: handle?.finished,
          // 新建会话的 ID 需从 --json 事件流提取，首版未实现提取，因此不写会话标识。
          session: { kind: 'dsh-headless', workspaceRoot },
        };
      } catch (error: any) {
        return { status: 'failed', adapter: kind, reason: `启动 DSH 会话失败：${error?.message ?? String(error)}`, command, args };
      }
    },
    async resume(request) {
      const session = request.session;
      if (!session) return { status: 'blocked', adapter: kind, reason: '原任务未记录 DSH 会话标识，无法续接，请新建会话执行返工。' };
      if (session.kind !== 'dsh-headless') {
        return { status: 'blocked', adapter: kind, reason: `记录的会话类型是 ${session.kind || '未知'}，原生 DSH 子代理不能由 headless 接管，请人工处理。`, session };
      }
      if (!text(session.id)) {
        return { status: 'blocked', adapter: kind, reason: '原 DSH headless 会话缺少会话 ID，无法按 --session-id 续接，请人工处理。', session };
      }
      if (!sameWorkspace(session.workspaceRoot, request.workspaceRoot)) {
        return { status: 'blocked', adapter: kind, reason: '原会话所属工作区与当前工作区不一致，续接会落到错误目录，请人工处理。', session };
      }
      const prompt = text(request.prompt);
      if (!prompt) return { status: 'failed', adapter: kind, reason: '任务简报为空，未启动 DSH 会话' };
      const command = resolveDshCommand(options.command);
      const args = buildArgs(session.id);
      try {
        const handle = await launch({ command, args, input: prompt, workspaceRoot: request.workspaceRoot, env: launchEnv });
        return {
          status: 'started',
          adapter: kind,
          command,
          args,
          input: prompt,
          pid: handle?.pid,
          finished: handle?.finished,
          session,
          resumeVerified: true,
        };
      } catch (error: any) {
        return { status: 'failed', adapter: kind, reason: `续接 DSH 会话失败：${error?.message ?? String(error)}`, command, args };
      }
    },
  };
}

