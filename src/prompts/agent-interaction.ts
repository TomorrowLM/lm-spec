import type { AdapterKind, UserInteractionLimit, UserInteractionQuestion, UserInteractionRequest } from '../adapters/contract.js';

const interactionLimitText: Record<UserInteractionLimit, string> = {
  'root-session-only': '由当前根会话调用；子代理不能直接提问',
  'required-follow-up': '用户跳过必填项时必须继续追问，不能写入空答案',
  'max-three-questions': '一次最多 3 个问题',
  'select-confirm-only': '只支持选择和确认问题',
  'two-to-three-options': '每题需 2–3 个互斥选项',
  'unsupported-types-fallback': '多选、自由文本和不支持的输入类型使用整组语言兜底',
};

export function renderUserInteractionLimits(limits: readonly UserInteractionLimit[]): string {
  return limits.map(limit => interactionLimitText[limit]).join('；');
}

export function renderNativeInteractionQuestion(request: UserInteractionRequest, question: UserInteractionQuestion, index: number): string {
  return [index === 0 ? request.prompt : undefined, question.label, question.help,
    question.required ? '此项必填。' : '此项可跳过。'].filter(Boolean).join('\n\n');
}

export function renderUserInteractionAnswerFormat(adapter: AdapterKind): string {
  if (adapter === 'dsh') return 'answers: [{ id, selected: [选项标签], custom?: string }]；按统一请求的 options.label -> options.value 映射，confirm 转为 boolean、number 转为 number，再用 lm-spec node input 一次保存。';
  if (adapter === 'codex') return '按问题 id 读取返回答案；选择项按统一请求的 options.label -> options.value 映射，confirm 转为 boolean，再用 lm-spec node input 一次保存。';
  return '';
}
