/** Structured choices made by the controller and rendered for the main Agent. */
export type FlowActionPrompt =
  | { kind: 'node-prompt'; nodeId: string; designId?: string; mode: 'handle' | 'human-input' | 'confirm' | 'collect-inputs' | 'plan-tasks' | 'collect-and-dispatch' | 'complete-with-result' | 'complete-stage' | 'guide-sync'; taskTarget?: string; missingInputs?: string[] }
  | { kind: 'group-confirm'; nodeIds: string[] }
  | { kind: 'resume-node-input'; nodeId: string; hint: string }
  | { kind: 'blocked-tasks'; nodeName: string }
  | { kind: 'wait-task-split'; nodeId: string }
  | { kind: 'dispatch-task'; taskId: string }
  | { kind: 'rework-task'; taskId: string }
  | { kind: 'review-task'; taskId: string }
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
    case 'apply-request': return `处理用户请求 ${action.requestId}：更新 index.md 后运行 lm-spec task add ${action.nodeId} --request ${action.requestId} --title "..."`;
  }
}
