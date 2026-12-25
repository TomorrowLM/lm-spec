/** Public flow action IDs. YAML references these IDs; implementation details stay in domain modules. */
export const ACTION_IDS = {
  taskRegister: 'task.register',
  taskDispatch: 'task.dispatch',
  taskRework: 'task.rework',
  taskCreate: 'task.create',
  nodeComplete: 'node.complete',
  nodeRetry: 'node.retry',
  nodeRework: 'node.rework',
  nodePause: 'node.pause',
  guideSync: 'guide.sync',
} as const;

export type ActionId = typeof ACTION_IDS[keyof typeof ACTION_IDS];

export const TASK_ACTION_IDS = new Set<string>([
  ACTION_IDS.taskRegister,
  ACTION_IDS.taskDispatch,
  ACTION_IDS.taskRework,
  ACTION_IDS.taskCreate,
]);

/** Public node actions mapped to the controller's internal transition vocabulary. */
export const NODE_TRANSITION_ACTIONS: Readonly<Record<string, 'complete' | 'retry' | 'rework' | 'pause'>> = {
  [ACTION_IDS.nodeComplete]: 'complete',
  [ACTION_IDS.nodeRetry]: 'retry',
  [ACTION_IDS.nodeRework]: 'rework',
  [ACTION_IDS.nodePause]: 'pause',
};

export const NODE_ACTION_IDS = new Set<string>([ACTION_IDS.guideSync]);

export function isTaskAction(action: unknown): action is string {
  return typeof action === 'string' && TASK_ACTION_IDS.has(action);
}

export function normalizeNodeTransitionAction(action: unknown): 'complete' | 'retry' | 'rework' | 'pause' | undefined {
  return typeof action === 'string' ? NODE_TRANSITION_ACTIONS[action] : undefined;
}
