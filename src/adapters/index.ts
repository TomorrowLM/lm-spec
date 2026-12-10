import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import path from 'node:path';

export type AdapterKind = 'copilot' | 'dsh';
export type HostKind = 'dsh' | 'vscode-agent' | 'unknown';

export interface AdapterCapabilities {
  start: boolean;
  queryStatus: boolean;
  readResult: boolean;
  cancel: boolean;
  resume: boolean;
}
export type AdapterOperation = keyof AdapterCapabilities;

export interface AgentSession {
  kind: string;
  id?: string;
  workspaceRoot?: string;
}

export interface DispatchRequest {
  workspaceRoot: string;
  prompt: string;
  files?: string[];
  /** 宿主环境里读到的当前会话标识，仅用于记录，不作为新建会话的参数。 */
  sessionId?: string;
}

export interface ResumeRequest {
  workspaceRoot: string;
  prompt: string;
  files?: string[];
  session?: AgentSession;
}

export interface ProcessOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface StartOutcome {
  status: 'started';
  adapter: AdapterKind;
  command: string;
  args: string[];
  input?: string;
  session: AgentSession | null;
  /** 仅 resume 成功时写入；表示适配器已核验本次请求确实指向原会话。 */
  resumeVerified?: boolean;
  pid?: number;
  finished?: Promise<ProcessOutcome> | ProcessOutcome;
  note?: string;
}

export interface BlockedOutcome {
  status: 'blocked';
  adapter: AdapterKind;
  reason: string;
  session?: AgentSession;
}

export interface FailedOutcome {
  status: 'failed';
  adapter: AdapterKind;
  reason: string;
  command?: string;
  args?: string[];
}

export type AdapterOutcome = StartOutcome | BlockedOutcome | FailedOutcome;

export interface CopilotLaunchRequest {
  command: string;
  args: string[];
  workspaceRoot: string;
}
export type CopilotLaunch = (request: CopilotLaunchRequest) => Promise<{ pid?: number } | void> | { pid?: number } | void;

export interface DshLaunchRequest {
  command: string;
  args: string[];
  input: string;
  workspaceRoot: string;
  /** 追加环境变量（如 DSH_PERMISSION_MODE）；未设置时继承当前进程环境。 */
  env?: Record<string, string>;
}
export type DshLaunch = (request: DshLaunchRequest) => Promise<LaunchHandle> | LaunchHandle;
export interface LaunchHandle {
  pid?: number;
  finished?: Promise<ProcessOutcome> | ProcessOutcome;
}

export interface CopilotAdapterOptions {
  launch?: CopilotLaunch;
  command?: string;
  /** 真实宿主实测确认「按会话 ID 续接原聊天」可用后才显式打开；默认一律阻塞返工。 */
  supportsResume?: boolean;
}

export interface DshAdapterOptions {
  launch?: DshLaunch;
  command?: string;
  profile?: string;
  /** 沙箱权限模式，经 DSH_PERMISSION_MODE 传给 headless；未设置沿用 DSH 默认 workspace-write。 */
  permissionMode?: string;
}

export type AdapterOptions = CopilotAdapterOptions | DshAdapterOptions;

export interface AgentAdapter {
  kind: AdapterKind;
  capabilities: AdapterCapabilities;
  supports(operation: AdapterOperation): boolean;
  /** 已支持的操作返回 null，调用方应走真实方法；不支持则返回可直接展示给用户的阻塞结论。 */
  guard(operation: AdapterOperation): BlockedOutcome | null;
  start(request: DispatchRequest): Promise<AdapterOutcome>;
  resume(request: ResumeRequest): Promise<AdapterOutcome>;
}

const operationLabels: Record<AdapterOperation, string> = {
  start: '启动任务',
  queryStatus: '查询状态',
  readResult: '读取结果',
  cancel: '取消执行',
  resume: '续接会话',
};

const copilotCapabilities: AdapterCapabilities = { start: true, queryStatus: false, readResult: false, cancel: false, resume: false };
const dshCapabilities: AdapterCapabilities = { start: true, queryStatus: true, readResult: true, cancel: false, resume: true };

const copilotResumeReason =
  '无法确认按会话 ID 续接原 Copilot 聊天：code chat 没有公开稳定的续聊参数，' +
  '自动重发会新建聊天而不是返工原会话。请在原聊天中手工粘贴返工简报，或在实测确认后显式启用 supportsResume。';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** 同一目录判定：绝对化后比较，Windows 路径大小写不敏感。 */
function sameWorkspace(left: unknown, right: unknown): boolean {
  const a = text(left);
  const b = text(right);
  if (!a || !b) return false;
  const resolvedA = path.resolve(a);
  const resolvedB = path.resolve(b);
  return process.platform === 'win32'
    ? resolvedA.toLowerCase() === resolvedB.toLowerCase()
    : resolvedA === resolvedB;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveCodeCommand(configured?: string): string {
  const explicit = text(configured);
  if (explicit) return explicit;
  const fromEnv = text(process.env.LM_SPEC_CODE_CLI) || text(process.env.CODE_CLI);
  return fromEnv || 'code';
}

function resolveDshCommand(configured?: string): string {
  return text(configured) || text(process.env.LM_SPEC_DSH_CLI) || 'dsh';
}

// Windows 上 code/dsh 解析到 .cmd 垫片，直接 spawn 会 ENOENT（CVE-2024-27980 后 Node 拒绝无 shell 启动 .cmd/.ps1），
// 只能经 cmd.exe；cmd.exe 会重新解释命令行，因此参数含换行或 & | < > ^ 时内容会被截断或拆成多条命令。
const cmdMeta = /[&|<>^\r\n]/;

function quoteCmd(value: string): string {
  return '"' + value.replace(/"/g, '\\"') + '"';
}

function needsCmdShim(command: string): boolean {
  return process.platform === 'win32' && !/\.(exe|com)$/i.test(command);
}

function defaultSpawn(command: string, args: string[], workspaceRoot: string, withStdin: boolean, extraEnv?: Record<string, string>): ChildProcess {
  const options: SpawnOptions = withStdin
    ? { cwd: workspaceRoot, detached: false, stdio: ['pipe', 'pipe', 'pipe'] }
    : { cwd: workspaceRoot, detached: true, stdio: 'ignore' };
  if (extraEnv && Object.keys(extraEnv).length) options.env = { ...process.env, ...extraEnv };
  if (!needsCmdShim(command)) return spawn(command, args, options);
  const unsafe = args.filter((arg) => cmdMeta.test(arg));
  if (unsafe.length > 0) {
    throw new Error(
      `Windows 下调用 ${command} 需经 cmd.exe，参数含换行或 & | < > ^ 会被重新解释而无法完整送达。` +
      '请把简报写入文件后用 --add-file 引用，或将 LM_SPEC_CODE_CLI / LM_SPEC_DSH_CLI 指向真实的 .exe，或为适配器注入 launch。',
    );
  }
  // 手工加引号并关闭 Node 的二次转义，实测可保留空格、引号与中文，且 stdin 正常透传。
  const inner = [command, ...args].map(quoteCmd).join(' ');
  return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', '"' + inner + '"'], {
    ...options,
    windowsVerbatimArguments: true,
  });
}

function collectOutcome(child: ChildProcess): Promise<ProcessOutcome> {
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
  child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
  return new Promise<ProcessOutcome>((resolve) => {
    let settled = false;
    const done = (outcome: ProcessOutcome) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    child.once('error', (error) => done({ exitCode: 1, stdout, stderr: error.message }));
    child.once('close', (code) => done({ exitCode: code ?? 1, stdout, stderr }));
  });
}

async function defaultCopilotLaunch(request: CopilotLaunchRequest): Promise<{ pid?: number }> {
  const child = defaultSpawn(request.command, request.args, request.workspaceRoot, false);
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (error) => reject(new Error(`无法启动 VS Code CLI：${error.message}`)));
  });
  child.unref();
  // 命令送达主进程、聊天窗口完成新建需要时间，留出间隔避免连续派发被合并进同一会话。
  await delay(800);
  return { pid: child.pid };
}

async function defaultDshLaunch(request: DshLaunchRequest): Promise<LaunchHandle> {
  const child = defaultSpawn(request.command, request.args, request.workspaceRoot, true, request.env);
  const finished = collectOutcome(child);
  child.stdin?.on('error', () => { /* 宿主提前退出时由 finished 汇总结果 */ });
  child.stdin?.end(request.input ?? '');
  return { pid: child.pid, finished };
}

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
        note: '命令送达 VS Code 即返回，聊天完成与否以 lm-spec submit 回写的结构化结论为准。',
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

export function createAdapter(kind: string, options: AdapterOptions = {}): AgentAdapter {
  if (kind === 'copilot') return createCopilotAdapter(options as CopilotAdapterOptions);
  if (kind === 'dsh') return createDshAdapter(options as DshAdapterOptions);
  throw new Error(`未知的 Agent 类型：${String(kind)}，可选值为 copilot 或 dsh`);
}
