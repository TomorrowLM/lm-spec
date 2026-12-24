import type { AgentAdapter, AdapterKind, AdapterOperation, AdapterCapabilities, BlockedOutcome, DispatchRequest, ResumeRequest, AdapterOutcome, SubagentHandoffRequest, SubagentHandoffResult, UserInteractionOption, UserInteractionRequest } from '../contract.ts';
import { delay, sameWorkspace, text, withTimeout } from '../shared/process.ts';
import { codexOptions, type CodexAdapterOptions } from './options.ts';
import { launchCodex } from './launcher.ts';

const capabilities: AdapterCapabilities = { start: true, queryStatus: false, readResult: false, cancel: false, resume: true };
const operationLabels: Record<AdapterOperation, string> = { start: '启动任务', queryStatus: '查询状态', readResult: '读取结果', cancel: '取消执行', resume: '续接会话' };

export function createCodexAdapter(options: CodexAdapterOptions = codexOptions()): AgentAdapter {
  const kind: AdapterKind = 'codex';
  const command = text(options.command) || text(process.env.LM_SPEC_CODEX_CLI) || 'codex';
  const launch = options.launch ?? launchCodex;
  const userInteraction = {
    tool: 'request_user_input',
    limits: ['仅根会话且宿主协作模式允许时可用', '一次最多 3 个问题；每题需 2–3 个互斥选项', '多选、自由文本和不支持的输入类型使用整组语言兜底'],
    prepare(request: UserInteractionRequest) {
      if (!request.questions.length || request.questions.length > 3) return null;
      const questions: { id: string; header: string; question: string; options: { label: string; description: string }[] }[] = [];
      for (let index = 0; index < request.questions.length; index++) {
        const question = request.questions[index];
        if (question.type !== 'select' && question.type !== 'confirm') return null;
        const choices: UserInteractionOption[] = question.type === 'confirm'
          ? [{ value: 'true', label: '确认' }, { value: 'false', label: '不确认' }]
          : question.options ?? [];
        if (choices.length < 2 || choices.length > 3) return null;
        questions.push({
          id: question.id,
          header: question.label.slice(0, 12),
          question: [index === 0 ? request.prompt : undefined, question.label, question.help,
            question.required ? '此项必填。' : '此项可跳过。'].filter(Boolean).join('\n\n'),
          options: choices.map(option => ({
            label: option.label,
            description: option.description ?? '',
          })),
        });
      }
      return {
        tool: 'request_user_input',
        arguments: { questions },
        answerFormat: '按问题 id 读取返回答案；选择项按统一请求的 options.label -> options.value 映射，confirm 转为 boolean，再用 lm-spec node input 一次保存。',
      };
    },
  };
  const commonArgs = (): string[] => [
    '--json',
    ...(text(options.model) ? ['--model', text(options.model)] : []),
    ...(text(options.profile) ? ['--profile', text(options.profile)] : []),
    ...(text(options.sandbox) ? ['--sandbox', text(options.sandbox)] : []),
  ];
  const guard = (operation: AdapterOperation): BlockedOutcome | null => capabilities[operation] ? null : {
    status: 'blocked', adapter: kind, reason: `Codex 适配器不支持${operationLabels[operation]}`,
  };
  return {
    kind, capabilities, supports: operation => capabilities[operation], guard,
    userInteraction,
    async prepareSubagentHandoff(request: SubagentHandoffRequest): Promise<SubagentHandoffResult> {
      // Codex handoff already passes the canonical brief in files; keep it out of prompt to avoid duplicating child context.
      const sections = [request.prompt];
      for (const resource of request.resourceContext.resources) sections.push(`\n附加资料：请读取 ${resource.path}`);
      for (const skill of request.resourceContext.skills) sections.push(`\n技能 ${skill.name}：请读取 ${skill.path} 并按其中说明执行。`);
      if (request.resourceContext.mcps.length) {
        sections.push(`\n节点声明的 MCP 工具（${request.resourceContext.mcpMode} 模式）：`);
        for (const mcp of request.resourceContext.mcps) {
          const tools = (mcp.tools ?? []).map(tool => request.resourceContext.mcpMode === 'gateway' ? `${mcp.server}__${tool}` : tool);
          sections.push(`- ${mcp.server}${tools.length ? `：${tools.join('、')}` : ''}${mcp.required ? '（必需）' : ''}${mcp.instructions ? `\n  使用说明：${mcp.instructions}` : ''}`);
        }
        sections.push('只能使用当前 Codex 子代理会话实际提供的 MCP 工具；不可用时按 blocked 提交，不得伪称已调用。');
      }
      const missing = request.resourceContext.missingSkills.length
        ? `子代理工作区未找到技能：${request.resourceContext.missingSkills.join('、')}；不得声称已读取，必要时按 blocked 回报。`
        : '';
      return {
        status: 'handoff', adapter: kind, tool: 'codex-native-subagent',
        arguments: { prompt: sections.join('\n'), label: request.label, taskId: request.taskId, designId: request.designId, runId: request.runId, workspaceRoot: request.workspaceRoot, files: request.files ?? [] },
        instructions: [
          '在当前 Codex 主会话使用宿主提供的原生子代理委派能力启动此任务，并将 arguments.prompt、workspaceRoot 和 files 原样交给子代理；不要启动 codex exec 嵌套会话。',
          `子代理启动后，使用 lm-spec --cwd "${request.workspaceRoot}" task progress ${request.taskId} --design ${request.designId} --run-id ${request.runId} --source host --session-id <子代理会话 ID> --host-status running --message "Codex 子代理已启动" 记录实际会话。`,
          '子代理必须按简报报告进度并调用 task submit；宿主会话状态不能代替 submit 或主 Agent review。无法启动或能力缺失时，按 blocked 回报，不要把任务留在 running。',
          missing,
        ].filter(Boolean).join('\n'),
        metadata: {
          skills: request.resourceContext.skills.map(item => ({ name: item.name, path: item.path })),
          mcps: request.resourceContext.mcps.map(item => ({ server: item.server, tools: item.tools ?? [], required: item.required ?? false })),
          missingSkills: request.resourceContext.missingSkills,
        },
      };
    },
    async start(request: DispatchRequest): Promise<AdapterOutcome> {
      const resourceContext = request.resourceContext;
      const sections = [request.prompt];
      if (resourceContext) {
        for (const resource of resourceContext.resources) sections.push(`\n附加资料：请读取 ${resource.path}`);
        for (const skill of resourceContext.skills) sections.push(`\n技能 ${skill.name}：请读取 ${skill.path} 并按其中说明执行。`);
        if (resourceContext.mcps.length) {
          sections.push(`\n当前节点声明的 MCP 工具（${resourceContext.mcpMode} 模式）：`);
          for (const mcp of resourceContext.mcps) {
            const tools = (mcp.tools ?? []).map(tool => resourceContext.mcpMode === 'gateway' ? `${mcp.server}__${tool}` : tool);
            sections.push(`- ${mcp.server}${tools.length ? `：${tools.join('、')}` : ''}${mcp.required ? '（必需）' : ''}${mcp.instructions ? `\n  使用说明：${mcp.instructions}` : ''}`);
          }
          sections.push('只能调用当前会话实际提供的同名 MCP 工具；若工具不存在，按 blocked 提交，不要伪称调用成功。');
        }
        if (resourceContext.missingSkills.length) sections.push(`\n本机未找到这些技能：${resourceContext.missingSkills.join('、')}。必要时按 blocked 提交。`);
      }
      const prompt = text(sections.join('\n'));
      if (!prompt) return { status: 'failed', adapter: kind, reason: '任务简报为空，未启动 Codex' };
      const args = ['exec', ...commonArgs(), '--cd', request.workspaceRoot, '-'];
      try {
        const handle = await launch({ command, args, workspaceRoot: request.workspaceRoot, input: prompt });
        const id = await Promise.race([handle.sessionId ?? Promise.resolve(undefined), delay(5000).then(() => undefined)]);
        return { status: 'started', adapter: kind, command, args,
          session: { kind: 'codex-exec', ...(id ? { id } : {}), workspaceRoot: request.workspaceRoot },
          pid: handle.pid, finished: handle.finished,
          ...(!id ? { note: 'Codex 已启动，但暂未从 JSONL 事件中取得 thread_id；本次运行不能自动续接。' } : {}) };
      } catch (error: any) {
        return { status: 'failed', adapter: kind, reason: `启动 Codex 失败：${error?.message ?? String(error)}`, command, args };
      }
    },
    async resume(request: ResumeRequest): Promise<AdapterOutcome> {
      const session = request.session;
      if (!session || session.kind !== 'codex-exec' || !text(session.id) || !text(request.runId)) {
        return { status: 'blocked', adapter: kind, reason: '原 Codex 执行没有可核验的 thread_id，无法续接；CLI 不会自动创建替代会话。', ...(session ? { session } : {}) };
      }
      if (!sameWorkspace(session.workspaceRoot, request.workspaceRoot)) {
        return { status: 'blocked', adapter: kind, reason: '原 Codex 会话所属工作区与当前工作区不一致，不能安全续接。', session };
      }
      const prompt = text(request.prompt);
      if (!prompt) return { status: 'failed', adapter: kind, reason: '返工简报为空，未续接 Codex 会话' };
      const sessionId = text(session.id);
      const args = ['exec', 'resume', '--json', ...(text(options.model) ? ['--model', text(options.model)] : []), sessionId, '-'];
      try {
        const handle = await launch({ command, args, workspaceRoot: request.workspaceRoot, input: `${prompt}\n\n本次 lm-spec 运行 ID：${request.runId}。提交任务结果时必须使用这个 --run-id，不能使用历史运行 ID。` });
        const resumedId = await withTimeout(handle.sessionId, 5_000);
        if (!resumedId || resumedId !== sessionId) {
          handle.terminate?.();
          return {
            status: 'blocked', adapter: kind,
            reason: !resumedId
              ? 'Codex 未通过 thread.started 事件确认原会话 ID，已终止未确认进程。'
              : `Codex 回报的 thread_id ${resumedId} 与原会话 ${sessionId} 不一致，已终止未确认进程。`,
            session,
          };
        }
        return { status: 'started', adapter: kind, command, args, session, pid: handle.pid, finished: handle.finished, resumeVerified: true };
      } catch (error: any) {
        return { status: 'failed', adapter: kind, reason: `续接 Codex 会话失败：${error?.message ?? String(error)}`, command, args };
      }
    },
  };
}
