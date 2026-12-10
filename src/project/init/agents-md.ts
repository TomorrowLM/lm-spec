export function agentsMdTemplate(): string {
  return [
    '# 项目研发约定',
    '',
    '本文件由 lm-spec 初始化生成，请按项目实际情况补充，后续初始化不会覆盖修改。',
    '',
    '- 需求、方案、任务与验收记录位于配置指定的文档目录，流程由 `.spec/config.yaml` 选择。',
    '- 修改代码前先确认范围与验收标准；无法确认的关键问题交用户决定，不做无依据猜测。',
    '- 执行 lm-spec 流程节点时按节点声明使用技能与 MCP，缺失资料时如实标注为未验证。',
    '',
  ].join('\n');
}

export const AGENTS_MD_BEGIN = '<!-- lm-spec:begin · written by lm-spec init -->';
export const AGENTS_MD_END = '<!-- lm-spec:end -->';
/** 旧版只写了 begin 标记；识别为不完整，避免误当作普通文本再追加一整套管理段。 */
export const AGENTS_MD_LEGACY_BEGIN = '<!-- lm-spec:begin -->';

/** 受管理段落：重复注入不重复追加；标记被手工改坏时拒绝，不猜原意。 */
export function injectAgentsMdSection(original: string | null): string {
  const section = [
    AGENTS_MD_BEGIN,
    '以下内容由 lm-spec 初始化管理，请勿在标记内手工修改。',
    '',
    '- 需求、方案、任务与验收按 lm-spec 技能的流程执行。',
    '- 缺少必要资源时如实标注为未验证或 blocked，不编造资料。',
    '- 本项目依赖 lm-spec CLI（命令 `lm-spec`）。命令不存在时先安装（需 Node ≥ 24.9）：`npm install --global lm-spec`，',
    '  然后在项目根执行 `lm-spec setup` 补齐本机技能与 MCP 配置，再开始需求开发。',
    '',
    AGENTS_MD_END,
    '',
  ].join('\n');
  if (original === null || !original.trim()) return `${section}`;
  const begin = original.indexOf(AGENTS_MD_BEGIN);
  const end = original.indexOf(AGENTS_MD_END);
  if (original.includes(AGENTS_MD_BEGIN) || original.includes(AGENTS_MD_END)) {
    if (begin < 0 || end < 0 || end < begin) throw new Error('AGENTS.md 中的 lm-spec 标记不完整，请手工修复后再注入');
    const managed = original.slice(begin, end + AGENTS_MD_END.length).trim();
    const expected = `${AGENTS_MD_BEGIN}\n以下内容由 lm-spec 初始化管理，请勿在标记内手工修改。\n\n- 需求、方案、任务与验收按 lm-spec 技能的流程执行。\n- 缺少必要资源时如实标注为未验证或 blocked，不编造资料。\n- 本项目依赖 lm-spec CLI（命令 \`lm-spec\`）。命令不存在时先安装（需 Node ≥ 24.9）：\`npm install --global lm-spec\`，\n  然后在项目根执行 \`lm-spec setup\` 补齐本机技能与 MCP 配置，再开始需求开发。\n${AGENTS_MD_END}`.trim();
    if (managed !== expected) {
      // 标记仍配对但内容被人工调整时按幂等处理：段落所有权已明确，不覆盖用户补充内容。
      if (!managed.startsWith(AGENTS_MD_BEGIN) || !managed.endsWith(AGENTS_MD_END)) {
        throw new Error('AGENTS.md 中的 lm-spec 标记段落已被修改，请手工合并后再重新注入');
      }
    }
    return original;
  }
  if (original.includes(AGENTS_MD_LEGACY_BEGIN)) throw new Error('AGENTS.md 中的 lm-spec 标记不完整，请手工修复后再注入');
  // 管理段放在文件开头：长文档末尾的指引容易被模型忽略，自举引导必须最先被读到。
  return `${section}${original.replace(/^\s+/, '')}`;
}

