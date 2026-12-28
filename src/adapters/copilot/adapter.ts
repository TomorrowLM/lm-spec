import type { AgentAdapter, AdapterKind, AdapterOperation, AdapterCapabilities, BlockedOutcome, DispatchRequest, ResumeRequest, AdapterOutcome, SubagentHandoffRequest, SubagentHandoffResult } from '../contract.ts';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { text } from '../shared/process.ts';
import { copilotOptions, type CopilotAdapterOptions } from './options.ts';
import { launchCopilot, resolveCodeCommand } from './launcher.ts';
import { renderAgentResourceContext, renderCopilotResourceReminder } from '../../prompts/agent-context.ts';

const capabilities: AdapterCapabilities = { start: true, queryStatus: false, readResult: false, cancel: false, resume: false };
const operationLabels: Record<AdapterOperation, string> = { start: '启动任务', queryStatus: '查询状态', readResult: '读取结果', cancel: '取消执行', resume: '续接会话' };

async function resourceNote(request: DispatchRequest): Promise<string | undefined> {
  const context = request.resourceContext;
  if (!context) return undefined;
  const content = renderAgentResourceContext(context);
  if (!content) return undefined;
  const directory = path.join(tmpdir(), 'lm-spec-copilot-context');
  await mkdir(directory, { recursive: true });
  const file = path.join(directory, `${randomUUID()}.md`);
  await writeFile(file, `${content}\n`, 'utf8');
  return file;
}

export function createCopilotAdapter(rawOptions: CopilotAdapterOptions = copilotOptions()): AgentAdapter {
  const options = rawOptions;
  const kind: AdapterKind = 'copilot';
  const currentCapabilities = capabilities;
  const launch = options.launch ?? launchCopilot;
  const args = (files: string[] | undefined, prompt: string): string[] => {
    // --profile 是 VS Code CLI 全局选项，放在 chat 子命令前。
    const result = options.profile?.trim() ? ['--profile', options.profile.trim()] : [];
    result.push('chat', '--mode', 'agent', '--new-window');
    for (const file of files ?? []) { const value = text(file); if (value) result.push('--add-file', value); }
    result.push(prompt);
    return result;
  };
  const guard = (operation: AdapterOperation): BlockedOutcome | null => currentCapabilities[operation] ? null : {
    status: 'blocked', adapter: kind,
    reason: `Copilot 适配器不支持${operationLabels[operation]}；请在原 Copilot 聊天中人工处理。`,
  };
  const start = async (request: DispatchRequest): Promise<AdapterOutcome> => {
    const originalPrompt = text(request.prompt);
    if (!originalPrompt) return { status: 'failed', adapter: kind, reason: '任务简报为空，未启动 Copilot 聊天' };
    const command = resolveCodeCommand(options.command);
    const note = await resourceNote(request);
    const prompt = note ? `${originalPrompt} ${renderCopilotResourceReminder()}` : originalPrompt;
    const files = [...new Set([...(request.files ?? []), ...(request.resourceContext?.resources.map(item => item.path) ?? []),
      ...(request.resourceContext?.skills.map(item => item.path) ?? []), ...(note ? [note] : [])])];
    const launchArgs = args(files, prompt);
    try {
      const result = await launch({ command, args: launchArgs, workspaceRoot: request.workspaceRoot });
      return { status: 'started', adapter: kind, command, args: launchArgs,
        session: { kind: 'copilot-chat', workspaceRoot: request.workspaceRoot }, pid: result.pid,
        note: '命令送达 VS Code 即返回；聊天完成以 lm-spec task submit 的结构化结论为准。' };
    } catch (error: any) {
      return { status: 'failed', adapter: kind, reason: `启动 Copilot 聊天失败：${error?.message ?? String(error)}`, command, args: launchArgs };
    }
  };
  return {
    kind, capabilities: currentCapabilities,
    supports: operation => currentCapabilities[operation],
    guard,
    start,
    async resume(request: ResumeRequest): Promise<AdapterOutcome> {
      const session = request.session;
      if (!session || session.kind !== 'copilot-chat' || !text(session.id)) {
        return { status: 'blocked', adapter: kind, reason: '没有可核验的 Copilot 原会话 ID，无法安全续接；请回到原聊天处理返工。', ...(session ? { session } : {}) };
      }
      return { status: 'blocked', adapter: kind, reason: 'VS Code code chat 没有公开稳定的按会话 ID 续聊参数；为避免新建替代会话，请回到原 Copilot 聊天处理返工。', session };
    },
    async prepareSubagentHandoff(_request: SubagentHandoffRequest): Promise<SubagentHandoffResult | null> {
      return null;
    },
    async prepareSubagentMessage(_request) {
      return null;
    },
  };
}
