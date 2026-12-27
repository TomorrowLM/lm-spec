import type { PlainObject } from '../project/config/index.js';

export type CodeCheckExecutionMode = 'inline' | 'subagent';

export interface CodeCheckCompletionPolicy {
  executionMode: CodeCheckExecutionMode;
  requiresResult: boolean;
}

/** Resolve the execution and completion behavior declared by a code-check node. */
export function codeCheckCompletionPolicy(node: PlainObject): CodeCheckCompletionPolicy {
  const execution = (node.execution ?? {}) as PlainObject;
  const transitions = Array.isArray(node.transitions) ? node.transitions as PlainObject[] : [];
  return {
    executionMode: execution.mode === 'subagent' ? 'subagent' : 'inline',
    requiresResult: transitions.some(rule =>
      rule.when && typeof rule.when === 'object' && Object.hasOwn(rule.when, 'result.status')),
  };
}

/** Render the short completion hint shown for a ready code-check node. */
export function codeCheckCompletionHint(nodeId: string, policy: CodeCheckCompletionPolicy): string {
  const resultFlag = policy.requiresResult ? ' --result-json <JSON>' : '';
  if (policy.executionMode === 'subagent') {
    const notifyComplete = `lm-spec node complete ${nodeId} --run-id RUN_ID${resultFlag}`;
    return `运行 lm-spec node start ${nodeId} 并保存 runId。若 CLI 返回原生子代理 tool/arguments，按当前宿主要求调用并把完成结果交回主会话；主会话核对后运行 ${notifyComplete}。若没有通知 API，将 CLI 返回的 childPrompt、nodeId 和 runId 交给子代理；子代理运行 lm-spec node report ${nodeId} --run-id RUN_ID --result-json <JSON>，主会话用 lm-spec flow wait 读取报告、核对后运行 lm-spec node complete ${nodeId} --run-id RUN_ID（默认采用账本报告）。子代理不得自行完成节点或触发 routing`;
  }
  return `完成只读审查并核对结论后运行 lm-spec node complete ${nodeId}${resultFlag}`;
}
