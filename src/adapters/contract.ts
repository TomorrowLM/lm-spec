export type AdapterKind = string;
export type HostKind = 'dsh' | 'vscode-agent' | 'codex' | 'unknown';

export interface AdapterCapabilities {
  start: boolean;
  queryStatus: boolean;
  readResult: boolean;
  cancel: boolean;
  resume: boolean;
}
export type AdapterOperation = keyof AdapterCapabilities;
export type AdapterOptions = Record<string, unknown>;

export interface AgentSession {
  kind: string;
  id?: string;
  workspaceRoot?: string;
}

export interface AgentResourceContext {
  mcpMode: 'local' | 'gateway';
  resources: { path: string; content?: string }[];
  skills: { name: string; path: string; content?: string }[];
  mcps: { server: string; tools?: string[]; instructions?: string; required?: boolean }[];
  missingSkills: string[];
}

export type UserInteractionFieldType = 'confirm' | 'select' | 'multiSelect' | 'text' | 'textarea' | 'number' | 'file';

export interface UserInteractionOption {
  value: string;
  label: string;
  description?: string;
}

/** Host-neutral question data. Adapters translate it to their host's user-input API. */
export interface UserInteractionQuestion {
  id: string;
  type: UserInteractionFieldType;
  label: string;
  required: boolean;
  help?: string;
  placeholder?: string;
  options?: UserInteractionOption[];
}

export interface UserInteractionRequest {
  title: string;
  prompt?: string;
  questions: UserInteractionQuestion[];
}

export interface NativeUserInteractionCall {
  tool: string;
  arguments: Record<string, unknown>;
  answerFormat: string;
}

export type UserInteractionLimit =
  | 'root-session-only'
  | 'required-follow-up'
  | 'max-three-questions'
  | 'select-confirm-only'
  | 'two-to-three-options'
  | 'unsupported-types-fallback';

/**
 * Describes a host-native question tool. prepare() returns null when a request
 * cannot be represented faithfully; callers then use the conversational fallback.
 */
export interface UserInteractionCapability {
  tool: string;
  limits: readonly UserInteractionLimit[];
  prepare(request: UserInteractionRequest): NativeUserInteractionCall | null;
}

export interface DispatchRequest {
  workspaceRoot: string;
  prompt: string;
  files?: string[];
  /** 当前宿主会话标识只作为来源信息；不得用于新建会话。 */
  sessionId?: string;
  resourceContext?: AgentResourceContext;
}

export interface ResumeRequest extends DispatchRequest {
  session?: AgentSession;
  /** 本次返工的账本运行 ID，必须一并提供给恢复的原会话用于 submit。 */
  runId?: string;
}

export interface ProcessOutcome {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface LaunchHandle {
  pid?: number;
  finished?: Promise<ProcessOutcome> | ProcessOutcome;
  /** Optional host session id extracted from the launcher's event stream. */
  sessionId?: Promise<string | undefined>;
  /** 可选的宿主工作区回显，用于确认恢复没有切换项目目录。 */
  sessionWorkspaceRoot?: Promise<string | undefined>;
  /** 无法完成握手时终止尚未确认的外部进程。 */
  terminate?: () => void;
}

export interface StartOutcome {
  status: 'started';
  adapter: AdapterKind;
  command: string;
  args: string[];
  input?: string;
  session: AgentSession | null;
  /** 仅 resume 成功时写入，表示适配器核验了恢复目标会话。 */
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

/** 原生子代理 handoff 的公共上下文；宿主私有格式由各自适配器构造。 */
export interface SubagentHandoffContext extends DispatchRequest {
  taskId?: string;
  nodeId?: string;
  designId: string;
  runId: string;
  label: string;
  brief: string;
  resourceContext: AgentResourceContext;
}

/** 一次 handoff 只关联一个 task 或一个流程节点。 */
export type SubagentHandoffRequest = SubagentHandoffContext & (
  | { taskId: string; nodeId?: never }
  | { nodeId: string; taskId?: never }
);

export interface SubagentHandoffResult {
  status: 'handoff';
  adapter: AdapterKind;
  tool: string;
  arguments: Record<string, unknown>;
  instructions: string;
  metadata?: Record<string, unknown>;
}

/** Host-native message to a live child session; preparing it does not send it. */
export interface SubagentMessageRequest {
  workspaceRoot: string;
  session: AgentSession;
  message: string;
  delivery?: 'queue' | 'steer';
}

export interface SubagentMessageResult {
  status: 'message';
  adapter: AdapterKind;
  tool: string;
  arguments: Record<string, unknown>;
}

export interface AgentAdapter {
  kind: AdapterKind;
  capabilities: AdapterCapabilities;
  supports(operation: AdapterOperation): boolean;
  /** 支持时返回 null；不支持时返回可展示的阻塞原因。 */
  guard(operation: AdapterOperation): BlockedOutcome | null;
  start(request: DispatchRequest): Promise<AdapterOutcome>;
  resume(request: ResumeRequest): Promise<AdapterOutcome>;
  /** Host-native structured user questions, when this adapter can prepare them. */
  userInteraction?: UserInteractionCapability;
  /** 原生子代理宿主可实现；返回 null 表示改用 start() 启动独立 Agent 进程。 */
  prepareSubagentHandoff?(request: SubagentHandoffRequest): Promise<SubagentHandoffResult | null>;
  /** 准备发给活动子代理的宿主原生消息；返回结果仍需宿主执行。 */
  prepareSubagentMessage?(request: SubagentMessageRequest): Promise<SubagentMessageResult | null>;
}

export type AdapterFactory = (options?: AdapterOptions) => AgentAdapter;
