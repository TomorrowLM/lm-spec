/** Structured choices made by the controller and rendered for the main Agent. */
export type FlowActionPrompt =
  | { kind: 'node-prompt'; nodeId: string; designId?: string; mode: 'handle' | 'human-input' | 'confirm' | 'collect-inputs' | 'plan-tasks' | 'collect-and-dispatch' | 'complete-with-result' | 'complete-stage' | 'complete-code-check' | 'complete-code-check-with-result' | 'guide-sync'; taskTarget?: string; missingInputs?: string[]; executionMode?: 'inline' | 'subagent' }
  | { kind: 'group-confirm'; nodeIds: string[] }
  | { kind: 'resume-node-input'; nodeId: string; hint: string }
  | { kind: 'blocked-tasks'; nodeName: string }
  | { kind: 'wait-task-split'; nodeId: string }
  | { kind: 'dispatch-task'; taskId: string }
  | { kind: 'rework-task'; taskId: string }
  | { kind: 'review-task'; taskId: string }
  | { kind: 'review-code-check-report'; nodeId: string }
  | { kind: 'apply-request'; requestId: string; nodeId: string };

/** Render a controller-selected action as concise instructions for the main Agent. */
export function renderFlowAction(action: FlowActionPrompt): string {
  switch (action.kind) {
    case 'node-prompt': {
      const prompt = `lm-spec node prompt ${action.nodeId}${action.designId ? ` --design ${action.designId}` : ''}`;
      switch (action.mode) {
        case 'handle': return `运行 ${prompt}，按节点展示方式处理`;
        case 'human-input': return `${prompt}，按节点展示方式呈现当前交互并提交 lm-spec node input ${action.nodeId} --answers-json <JSON>`;
        case 'confirm': return `运行 ${prompt}，按节点展示方式向用户确认；再运行 lm-spec task confirm ${action.nodeId} --note "结论"`;
        case 'collect-inputs': return `${prompt}，按节点展示方式收集输入或补齐必要资源，再执行节点`;
        case 'plan-tasks': return `运行 ${prompt}，按节点展示方式处理；再按计划运行 lm-spec task add ${action.nodeId} --title "..."${action.taskTarget ? `（任务归属 ${action.taskTarget}）` : ''}`;
        case 'collect-and-dispatch': return `运行 ${prompt}，按节点展示方式收集必填输入（${(action.missingInputs ?? []).join('、')}）；再派发所属任务`;
        case 'complete-with-result': return `运行 ${prompt}，按节点展示方式处理；更新证据后运行 lm-spec node complete ${action.nodeId} --result-json <JSON>`;
        case 'complete-stage': return `运行 ${prompt}，按节点展示方式处理；再执行阶段 ${action.nodeId}，写入 outputs 后运行 lm-spec node complete ${action.nodeId}`;
        case 'complete-code-check': return action.executionMode === 'subagent'
          ? `运行 ${prompt}，按节点展示方式准备只读子代理；派发前运行 lm-spec node start ${action.nodeId}，保存返回的 runId 并将 nodeId、runId 一并交给子代理。宿主通知到达时主会话核对后运行 lm-spec node complete ${action.nodeId} --run-id RUN_ID；没有通知 API 时子代理运行 node report ${action.nodeId} --run-id RUN_ID --result-json <JSON>，主会话运行 lm-spec flow wait 后核对报告，再用同一 runId complete。`
          : `运行 ${prompt}，完成只读审查并核对结论后运行 lm-spec node complete ${action.nodeId}`;
        case 'complete-code-check-with-result': return action.executionMode === 'subagent'
          ? `运行 ${prompt}，按节点展示方式准备只读子代理；派发前运行 lm-spec node start ${action.nodeId}，保存返回的 runId 并将 nodeId、runId 一并交给子代理。宿主通知到达时主会话核对后运行 lm-spec node complete ${action.nodeId} --run-id RUN_ID --result-json <JSON>；没有通知 API 时子代理运行 node report ${action.nodeId} --run-id RUN_ID --result-json <JSON>，主会话运行 lm-spec flow wait 后核对报告，再用同一 runId complete（可省略 result-json 采用账本报告）。返工时填写受影响的 reviewed task IDs 和原因，阻塞时填写原因。`
          : `运行 ${prompt}，完成只读审查并核对结论后运行 lm-spec node complete ${action.nodeId} --result-json <JSON>。返工时填写受影响的 reviewed task IDs 和原因，阻塞时填写原因。`;
        case 'guide-sync': return `运行 ${prompt}，按节点展示方式呈现操作预览和确认；再按节点声明执行 guide preview / apply`;
      }
    }
    case 'group-confirm': return `lm-spec task confirm ${action.nodeIds.join(',')} --note "一次性评审需求、方案与计划"`;
    case 'resume-node-input': return `${action.hint}；处理后运行 lm-spec node input ${action.nodeId} --answers-json "{}" 恢复`;
    case 'blocked-tasks': return `先处理 ${action.nodeName} 的阻塞原因，再 lm-spec task list --status blocked`;
    case 'wait-task-split': return `等待任务拆分节点登记 ${action.nodeId} 的编码 task`;
    case 'dispatch-task': return `lm-spec task dispatch ${action.taskId}`;
    case 'rework-task': return `lm-spec task rework ${action.taskId}`;
    case 'review-task': return `lm-spec task review ${action.taskId} --pass --note "..."`;
    case 'review-code-check-report': return `核对子代理写入的 ${action.nodeId} 审查报告；确认后运行 lm-spec node complete ${action.nodeId} --run-id RUN_ID，默认采用账本报告，必要时用 --result-json <JSON> 修正结论`;
    case 'apply-request': return `处理用户请求 ${action.requestId}：更新 index.md 后运行 lm-spec task add ${action.nodeId} --request ${action.requestId} --title "..."`;
  }
}
