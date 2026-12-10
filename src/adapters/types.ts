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

