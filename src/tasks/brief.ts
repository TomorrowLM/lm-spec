import type { PlainObject } from '../project/config/index.js';
import { evidencePath, nodeVariables, taskResultPath, type DesignContext } from '../documents/design/context.js';
import { nodeOutputSpecs } from '../nodes/shared/outputs.js';
import { renderTemplate, resolveTemplate } from '../documents/templates/index.js';

export async function taskBrief(context: DesignContext, node: PlainObject, task: PlainObject, designTitle?: string, executionId?: string, inputAnswers: Record<string, Record<string, unknown>> = {}): Promise<string> {
  const variables = { nodeId: node.id, taskId: task.id, attempt: String(task.attempt ?? 1), nodeEvidence: evidencePath(context, node.id) };
  const specs = nodeOutputSpecs(context, node, variables);
  const taskResultFile = typeof task.resultFile === 'string' ? task.resultFile : undefined;
  const additionalOutputs = specs.filter(item => item.file !== taskResultFile);
  const prerequisites = node.prerequisites ?? {};
  const inputs = (node.inputs ?? []).map((input: PlainObject) => `${input.node}(${input.artifact ?? 'outputs'})`).join('、') || '无';
  // 套用模板的产出把骨架直接写进简报，子 Agent 无需再猜文档结构。
  const skeletons: string[] = [];
  for (const spec of specs) {
    if (!spec.template) continue;
    const resolved = await resolveTemplate(context.root, context.templatesDir, spec.template);
    if (!resolved) { skeletons.push(`- ${spec.file}\n  （模板 ${spec.template} 未找到，按节点说明自行组织）`); continue; }
    const rendered = renderTemplate(resolved.content, {
      ...nodeVariables(context, variables),
      taskId: task.id, taskTitle: String(task.title ?? ''), resultFile: String(task.resultFile ?? ''),
      nextResultFile: task.execution ? String(task.resultFile ?? '') : taskResultPath(context, task.id, (task.attempt ?? 1) + 1),
      designId: context.designId, flow: context.flowName, nodeName: String(node.name ?? node.id),
      title: designTitle ?? context.designId, date: context.designId.slice(0, 10),
    });
    skeletons.push(`- ${spec.file}（模板 ${resolved.source}${rendered.unresolved.length ? `；未替换占位符 ${rendered.unresolved.join('、')}` : ''}）\n\n\`\`\`markdown\n${rendered.text.trimEnd()}\n\`\`\``);
  }
  return [
    `# lm-spec 任务简报`,
    ``,
    `- 需求：${context.designId}  流程：${context.flowName}  节点：${node.name ?? node.id} (${node.id})`,
    `- 任务：${task.title} (${task.id})`,
    `- 工作区：${context.root}`,
    `- 需求目录：${context.designRef}`,
    ``,
    `## 目标与要求`,
    // instructions 里的裸占位符（如 {guideDir}）按合并配置与流程变量展开，
    // 子 Agent 拿到的是实际路径而不是待解析模板。
    (() => {
      const raw = String(node.instructions ?? '').trim();
      if (!raw) return '（节点未声明 instructions，按节点名称和上游产物执行）';
      const vars = nodeVariables(context, variables);
      // 裸占位符查节点变量；带点路径（如 {output.guide.dir}）直接按合并配置树取值。
      return raw.replace(/\{([a-zA-Z_][\w]*(?:\.[a-zA-Z_][\w]*)*)\}/g, (match, name: string) => {
        if (typeof vars[name] === 'string') return vars[name];
        if (!name.includes('.')) return match;
        let cursor: any = context.config;
        for (const key of name.split('.')) {
          if (!cursor || typeof cursor !== 'object' || !(key in cursor)) return match;
          cursor = cursor[key];
        }
        return typeof cursor === 'string' || typeof cursor === 'number' ? String(cursor) : match;
      });
    })(),
    ...(typeof task.requestContent === 'string' && task.requestContent.trim() ? ['', '## 用户追加要求', task.requestContent.trim()] : []),
    ``,
    `## 上游参考（按需查阅）`,
    `- 相关产物：${inputs}`,
    `依赖只控制流程先后；这些路径供任务需要时参考，不要求全部打开。`,
    ...(Object.keys(inputAnswers).length ? ['', '## 已确认的用户输入', '以下回答来自节点输入账本，必须沿用；不要重复询问或自行替换。', '```json', JSON.stringify(inputAnswers), '```'] : []),
    ...(Array.isArray(task.resources) && task.resources.length ? task.resources.map((item: string) => `- 附加资料：${item}`) : []),
    ``,
    `## 必须产出`,
    ...(additionalOutputs.length ? additionalOutputs.map(item => `- ${item.file}`) : []),
    ...(taskResultFile ? [`- 结果文件：${taskResultFile}`] : ['- 结果文件（见任务记录）']),
    ...(skeletons.length ? [``, `## 产出文档骨架`, ...skeletons] : []),
    ``,
    `## 前置能力`,
    `- 技能：${(prerequisites.skills ?? []).join('、') || '无'}`,
    `- MCP：${(prerequisites.mcp ?? []).map((item: string | PlainObject) => typeof item === 'string' ? `${item}(可选)` : `${item.server}${item.required ? '(必需)' : '(可选)'}`).join('、') || '无'}`,
    `- 工具：${(prerequisites.tools ?? []).join('、') || '无'}`,
    ...(Array.isArray(node.resourceInstructions) ? node.resourceInstructions.map((item: PlainObject) => `- ${item.resource}：${item.instructions}`) : []),
    `  CLI 不安装 MCP，也不修改宿主配置；缺失的必需能力要按 blocked 回传，不得编造资料。`,
    ``,
    `## 范围约束`,
    `- 只修改本任务允许的文件；需要扩大范围时先 blocked 并说明原因。`,
    `- 能从源码或既有文档确认的事实，不反问用户。`,
    ``,
    `## 执行状态回报`,
    `开始执行和每个重要阶段完成后，调用以下命令回报进度；message 写明当前正在做什么。`,
    '```bash',
    `lm-spec task progress ${task.id} --design ${context.designId} --run-id ${executionId ?? 'RUN_ID'} --message "正在处理……"`,
    `lm-spec task progress ${task.id} --design ${context.designId} --run-id ${executionId ?? 'RUN_ID'} --message "正在运行……" --tool "工具或命令名称"`,
    '```',
    `调用长时间工具前先使用带 --tool 的回报；工具返回后再回报结果（不带 --tool）。工具调用等待返回期间不会因心跳间隔而超时。RUN_ID 使用本次派发输出中的运行 ID。`,
    ``,
    `## 完成后必须回写`,
    '```bash',
    `lm-spec task submit ${task.id} --design ${context.designId} --run-id ${executionId ?? 'RUN_ID'} --status succeeded --summary "实际产出与位置"`,
    `lm-spec task submit ${task.id} --design ${context.designId} --run-id ${executionId ?? 'RUN_ID'} --status blocked --reason "缺少什么、需要谁决定"`,
    '```',
    `RUN_ID 使用本次派发输出或派发消息中的运行 ID，不能从当前账本推测替换；结论字段 status ∈ succeeded|blocked|failed；succeeded 时 summary 非空且 reason 为空；结果文件必须存在且非空。`,
  ].join('\n');
}

