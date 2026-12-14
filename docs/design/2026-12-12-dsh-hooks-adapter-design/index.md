# DSH 生命周期钩子适配

- 需求标识：2026-12-12-dsh-hooks-adapter-design
- 流程：standard
- 节点：需求与现状调研（discovery）
- 调研日期：2026-12-13

## 背景与目标

最初讨论时，Copilot `agentStop` 安装器位于公共 hooks 子目录，DSH 子代理交接协议则内联在 `src/cli/commands/task.ts`。后续多 Agent 目录决策将每个宿主的 hook 放回各自适配器下；当前 DSH 子代理交接实现位于 `src/adapters/dsh/hooks/subagent-handoff.ts`，Copilot Stop hook 位于 `src/adapters/copilot/hooks/stop.ts`。

## 现状

- `src/adapters/copilot/hooks/stop.ts` 安装用户级 Copilot `agentStop` hook；任务未完成时由 hook 阻止会话结束。
- `src/cli/commands/task.ts` 在 DSH 原生子代理分支输出 `lm_spec_start_subagent` 的调用参数，并要求主会话在完成通知后查询 `lm_spec_subagent_status`、同步进度并走任务提交/审查。
- 参考插件 `D:\LM\lm-ai-future\工具\dsh\插件\dsh-task-orchestrator\src\host.ts` 已在 DSH 宿主内调用 `SessionController.prompt({ mode: 'queue' })` 通知发起会话。该 API 依赖 DSH 插件宿主上下文，lm-spec CLI 不能直接调用。
- 参考插件的可配置节点 Hook 动作尚未实现；其 `host.ts` 会拒绝带 Hook 配置的拓扑。因此本次复用的是现有子代理生命周期通知协议，不接入尚未实现的自定义 Hook 动作。
- 本次只修改 `D:\LM\lm-spec`；参考 DSH 插件只读，不修改、不复制其宿主 API 调用实现。

## 范围

- 本次包含：将 DSH 子代理交接适配放在 `src/adapters/dsh/hooks/subagent-handoff.ts`，封装 lm-spec 侧交接参数和后续处理说明；由任务派发分支调用；同步架构文档。
- 本次不做：修改 DSH 插件；在 CLI 进程内调用 `SessionController`；实现自定义 `node/before-complete` 等 DSH 生命周期 Hook 动作；替代账本 `submit` / `review` 状态管理。

## 约束与依赖

- DSH 宿主队列通知仍由已存在的 DSH 插件完成。
- lm-spec 账本仍是任务状态唯一权威来源；DSH 子代理终态只代表执行器状态，不自动完成任务或审查任务。
- DSH 子代理调用需要携带本次 `taskId`、`designId` 和 `runId`，并由主会话按通知查询执行器状态。

## 验收标准

1. `src/adapters/dsh/hooks/subagent-handoff.ts` 存在，并负责构造 DSH 原生子代理交接内容。
2. `task dispatch` 的 DSH 原生子代理分支通过该模块生成工具参数与后续指引，不再内联拼接该宿主协议。
3. 交接继续使用 `lm_spec_start_subagent` / `lm_spec_subagent_status`；任务提交和主 Agent 审查仍由 lm-spec CLI 命令执行。
4. DSH 插件仓库没有改动；Copilot hook 行为不变。
5. TypeScript 构建通过。

## 待确认问题

无。用户已确认每个 Agent 的 hooks 放在对应适配器目录下，并明确不修改 DSH 插件仓库。

## 技术方案与实施计划

### 方案比较

1. 在 lm-spec CLI 中直接监听 DSH `SessionController` 或 `ctx.on` 事件：不可行，这些对象只存在于 DSH 插件宿主上下文，CLI 进程拿不到。
2. 解析 `dsh --json` headless 事件流：适用于 lm-spec 启动的 headless 进程，不覆盖当前 DSH 主会话通过原生子代理工具派发的路径。
3. 封装现有 DSH 原生子代理交接协议：在 `src/adapters/dsh/hooks/subagent-handoff.ts` 负责构造 `lm_spec_start_subagent` 调用参数及完成后的 CLI 操作指引；继续由当前 DSH 插件监听 activation 并用 `SessionController` 排队通知。该方案只修改 lm-spec，复用当前已工作的宿主边界，选用此方案。

### 组件与数据流

```text
lm-spec task dispatch
  → 读取简报、附加资料和技能
  → adapters/dsh/hooks/subagent-handoff.ts 构造 DSH 子代理交接包
  → 主会话调用 lm_spec_start_subagent(taskId/designId/runId)
  → DSH 插件监听 activation 终态并排队通知主会话
  → 主会话调用 lm_spec_subagent_status
  → 按实际结果同步 progress / submit / review
```

`dsh.ts` 是 lm-spec 到 DSH 插件工具协议的适配层，不复制 DSH 插件内的宿主事件监听器，也不直接改写任务账本。现有 `src/hooks/lifecycle.ts` 仍是公共生命周期事件的数据契约；本次不增加事件总线。

### 文件范围

- 新增 `src/adapters/dsh/hooks/subagent-handoff.ts`：声明 DSH 原生子代理交接输入/输出类型，导出无副作用的交接包构造函数，集中生成工具名、参数和完成后处理说明。
- 修改 `src/cli/commands/task.ts`：保留简报、技能和附加资料读取；将 DSH 分支的工具参数及后续说明交给 `dsh.ts` 生成。
- 修改 `DESIGN.md`：注明 `adapters/<agent>/hooks/` 承载各 Agent 专属 hook，并区分 CLI 适配与插件宿主事件监听。
- 不修改 `D:\LM\lm-ai-future\工具\dsh\插件\dsh-task-orchestrator`。

### 验收与验证

- DSH 派发仍生成 `lm_spec_start_subagent` 工具调用，携带任务 ID、需求 ID 与本次 runId。
- 交接指引保留 started/running/completed/failed/unknown 状态同步、非空结果提交和主 Agent review 要求；子代理结束不直接变成 reviewed。
- Copilot 路径、通用 inline/headless DSH process adapter 与账本状态规则保持原行为。
- 执行 `npm run build` 检查 TypeScript 编译；按当前指令不运行自动化测试。

## 交付摘要

- 新增 `src/adapters/dsh/hooks/subagent-handoff.ts`，统一生成 DSH 原生子代理交接参数与后续状态处理指引；由 `task dispatch` 的 DSH 分支调用。
- 保留任务简报、附加资料和可读取技能正文的交接；要求带本次 `taskId`、`designId`、`runId`，并保留进度回写、结构化提交、结果文件检查和主 Agent review。
- 更新 `DESIGN.md`，新增 `docs/features/adapters/README.md`，说明适配器职责与 DSH 插件宿主边界。没有修改 DSH 插件仓库。

### 验证与审查

- `npm run build`：通过。
- `git diff --check`：通过；仅提示工作区 LF/CRLF 换行转换。
- 独立代码审查：未发现 Critical、Important 或 Minor 问题，详见 `evidence/review.md`。
- DSH 适配初次验收时未运行测试套件；后续适配器定向回归 6/6 通过。完整测试套件和真实 DSH 桌面端到端验证仍未执行。

### 未解决事项

- DSH 子代理是否继承主会话 MCP 工具尚未验证；本次适配没有为子代理单独配置 MCP。
- 后续目录重构时已通过隔离 npm 缓存重建 GitNexus 索引；结构检查为 0 个导入环。FTS 原生扩展仍不可用，全文检索关闭；变更分析列出 21 条受影响流程，需结合源码、类型检查和定向测试理解，不能把静态风险等级当作执行失败证据。
- `lm-spec node prompt` 对 `implementation` 的 `{taskId}` 与 `feature-sync` 的 `{module}` 占位符仍无法自动解析。功能说明节点通过 `feature preview --module adapters` 完成预览与确认写入；该通用模板/变量问题不在本次适配范围内。
