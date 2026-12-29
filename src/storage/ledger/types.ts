export type TaskStatus = 'pending' | 'running' | 'blocked' | 'completed' | 'failed' | 'rework_requested' | 'reviewed';
export type NodeStatus = 'pending' | 'ready' | 'running' | 'waiting' | 'completed' | 'reviewed' | 'confirmed' | 'rejected' | 'blocked' | 'failed';
export type FlowNodeType = 'agent' | 'code-check' | 'human' | 'action';
export type BugStatus = 'pending_confirmation' | 'confirmed' | 'rejected';
export interface BugRecord { id: string; source: 'yunxiao'; sourceId: string; title: string; sourceUrl?: string; status: BugStatus; file: string; taskIds: string[]; createdAt: string; }
export interface BugInput { id: string; source: 'yunxiao'; sourceId: string; title: string; sourceUrl?: string; file: string; }
export interface FlowNode {
  id: string;
  type: FlowNodeType;
  execution?: { mode?: 'inline' | 'subagent'; parallel?: boolean; group?: string };
  presentation?: 'auto' | 'compact' | 'full';
  action?: string;
  resources?: {mode: string; items: ResourceItem[]};
  missingResources?: ResourceItem[];
  conditionValues?: Record<string, unknown>;
  transitions?: Transition[];
  result?: NodeResult;
  /** 子代理 code-check 的待核对报告；不触发 routing，须由主 Agent complete 后消费。 */
  report?: NodeReport;
  /** 当前 code-check 子代理执行 ID，用于拒绝旧会话的迟到报告。 */
  runId?: string;
  evidenceHashes?: Record<string,string>;
  retryReason?: string;
  history?: Partial<FlowNode>[];
  /** Planner node that can register implementation tasks; omitted when the task executes in the same node. */
  taskSplit?: boolean;
  /** Public routing ID of the task.register declaration compiled from the flow. */
  taskRegistrationRouteId?: string;
  /** Public routing ID consumed by this node's task-ready declaration. */
  taskSourceRouteId?: string;
  /** Implementation node that owns tasks registered by a taskSplit planner. */
  taskTarget?: string;
  /** Node whose status is derived from its implementation tasks. */
  taskExecution?: boolean;
  /** Approval node confirms or rejects every pending bug in the design ledger. */
  bugApproval?: boolean;
  /** Ordered resource and input configuration compiled from the flow's resources declaration. */
  resourceSelection?: ResourceSelectionConfig;
  prerequisites?: Record<string, unknown>;
  /** 用户输入项定义，由 node input 写入的答案与流程配置分开保存。 */
  userInputs?: UserInputDefinition[];
  /** 资源选择和 userInputs 统一保存在此映射中。 */
  inputAnswers?: Record<string, unknown>;
  inputAnswersAt?: string;
  dependsOn?: string[];
  status?: NodeStatus;
  /** 确认节点的人工结论与时间，仅由 confirm 写入，作为审计依据。 */
  decisionNote?: string;
  /** 给出结论的执行者，仅作记录，不做身份认证。 */
  decidedBy?: string;
  decidedAt?: string;
  /** guide.sync action 经确认写入的项目地图文件，作为完成依据。 */
  appliedTargets?: string[];
  /** 非 task 阶段通过 node complete 登记的输出证据。 */
  completedOutputs?: string[];
  completedAt?: string;
}
export interface ResourceSelectionConfig {
  mode: 'choose' | 'all' | 'none';
  skills: (string | { name: string; instructions?: string; inputs?: UserInputDefinition[] })[];
  mcp: (string | { server: string; tools?: string[]; required?: boolean; instructions?: string; inputs?: UserInputDefinition[] })[];
  tools?: string[];
  order: string[];
  inputs: UserInputDefinition[];
}
export type Condition = Record<string,unknown>;
export interface ResourceItem { type:string; name:string; instructions?:string; when?:Condition; required?:boolean; tools?:string[]; }
export interface Transition { when:Condition; action:'complete'|'pause'|'rework'|'retry'; target?:string; }
export interface NodeResult { status:'passed'|'partial'|'blocked'|'failed'; reason?:string; tasks?:string[]; }
export interface NodeReport { runId: string; result: NodeResult; reportedAt: string; }
export interface FlowSubmission { revision:number; files:Record<string,string>; }
export interface UserInputOption { value: string; label: string; description?: string; }
export interface UserInputDefinition {
  id: string;
  label: string;
  when?: Condition;
  source?:string;
  type: 'textarea' | 'file' | 'number' | 'text' | 'select' | 'multiSelect' | 'confirm';
  required?: boolean;
  whenResourceSelected?: string;
  options?: UserInputOption[];
  placeholder?: string;
  help?: string;
}
export interface Verdict { status: 'succeeded' | 'blocked' | 'failed'; summary: string; reason: string; artifacts?: string[]; }
export interface SessionRef { kind: string; sessionId?: string; [key: string]: unknown; }
export interface TaskActivity {
  state: 'running' | 'tool-running';
  message: string;
  source: 'agent' | 'host';
  updatedAt: string;
  hostStatus?: 'running' | 'completed' | 'failed' | 'unknown';
  tool?: string;
  sessionId?: string;
}
export interface TaskOrigin {
  kind: 'user-rework' | 'user-addition' | 'scope-change';
  requestId: string;
  reportedFrom: { kind: 'main' | 'subagent'; taskId?: string; runId?: string };
  designFile: string;
}
export interface TaskInput { id: string; nodeId: string; title: string; dependsOn: string[]; executor?: string; resultFile: string; task?: string; sourceRouteId?: string; writeScope?: string[]; execution?: { mode: 'inline' | 'subagent'; agent: string; parallel?: boolean; source?: 'node-default' }; resources?: string[]; maxAttempts?: number; origin?: TaskOrigin; }
export interface TaskExecutionHistory { changedAt: string; note: string; previousExecution: TaskInput['execution']; previousWriteScope?: string[]; }
export interface Iteration { attempt: number; resultFile: string; verdict?: Verdict; reviewNote?: string; }
export interface TaskResetRecord { from: TaskStatus; to: 'pending'; resetAt: string; note: string; previousRunId?: string; previousDiagnostic?: string; }
export interface Task extends TaskInput { status: TaskStatus; attempt: number; executionHistory?: TaskExecutionHistory[]; reworkCount?: number; sessionRef?: SessionRef; activity?: TaskActivity; resetHistory?: TaskResetRecord[]; verdict?: Verdict; reviewNote?: string; diagnostic?: string; dispatch?: 'intent' | 'started'; iterations?: Iteration[]; previousResultHash?: string; currentRework?: string; reworks?: { id: string; requestId?: string; status: 'requested' | 'running' | 'completed' | 'reviewed' }[]; runtimes?: { id?: string; iteration?: number; agent?: string; sessionRef?: SessionRef; activity?: TaskActivity; reworkId?: string; status: string; startedAt: string; completedAt?: string }[]; }
export interface Ledger {
  schemaVersion: 1 | 2;
  revision: number;
  designId: string;
  flow: string;
  /** 需求标题，仅用于简报与文档渲染；缺失时按 designId 处理。 */
  title?: string;
  level?: string;
  /** 轻量路径合并评审的确认点，由中控按流程 classify 计算后一次性写入，作为门禁判定数据。 */
  mergedApprovals?: string[];
  /** 允许把上述确认点延后到同一次评审的节点集合（合并窗口）。 */
  mergeWindow?: string[];
  nodes: FlowNode[];
  /** Bug records are optional for compatibility with existing design ledgers. */
  bugs?: BugRecord[];
  tasks: Task[];
}

export type Operation =
  | { type: 'status' }
  | { type: 'addBug'; bug: BugInput }
  | { type: 'addTask'; task: TaskInput; bugIds?: string[] }
  | { type: 'resetTasks'; taskIds: string[]; note: string }
  | { type: 'configureTasks'; tasks: { taskId: string; mode: 'inline' | 'subagent'; parallel: boolean; writeScope: string[] }[]; note: string }
  | { type: 'dispatchIntent'; taskId: string; runId?: string; executionMode?: 'inline' | 'subagent'; agent?: string }
  | { type: 'attachStartingSession'; taskId: string; runId: string; sessionRef: SessionRef }
  | { type: 'markRunning'; taskId: string; runId?: string; sessionRef: SessionRef }
  | { type: 'checkpoint'; taskId: string; runId: string }
  | { type: 'requestRework'; taskId: string; requestId: string; content: string; reportedFrom: TaskOrigin['reportedFrom'] }
  | { type: 'progress'; taskId: string; runId?: string; attempt?: number; message: string; source: 'agent' | 'host'; hostStatus?: 'running' | 'completed' | 'failed' | 'unknown'; tool?: string; sessionId?: string }
  | { type: 'submit'; taskId: string; runId?: string; attempt?: number; verdict: Verdict; expectedOutputs?: string[] }
  | { type: 'review'; taskId: string; passed: boolean; actor: string; note: string; reworkContent?: string }
  | { type: 'reworkIntent'; taskId: string; runId?: string; maxAttempts?: number; resultFile?: string; startNewSession?: boolean; agent?: string }
  | { type: 'rework'; taskId: string; runId?: string; maxAttempts?: number; resumeConfirmed: boolean; resultFile?: string }
  | { type: 'block'; taskId: string; reason: string }
  | { type: 'confirm'; nodeId: string; approved: boolean; note?: string; actor?: string }
  | { type: 'startNode'; nodeId: string; runId: string }
  | { type: 'reportNode'; nodeId: string; runId: string; result: NodeResult }
  | { type: 'abortNode'; nodeId: string; runId: string; reason: string; sessionStopped: boolean }
  | { type: 'completeNode'; result?: NodeResult; submission?:FlowSubmission; nodeId: string; runId?: string; outputs: string[] }
  | { type: 'setNodeInputs'; submission?: FlowSubmission; nodeId: string; answers: Record<string, unknown> }
  | { type: 'docApplied'; nodeId: string; targets: string[] }
  | { type: 'syncNodes'; bindings?: Partial<FlowNode>[]; revision?: number; statuses: Record<string, NodeStatus> };

