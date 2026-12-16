# 子代理派发默认执行者选择修复

> 本文件记录派发默认执行者问题的历史分析。下方原方案曾包含流程级 `defaults.executor`；该字段已由后续决策移除，当前规则见下方“后续决策”。

## 后续决策（2026-12-16）

流程不再声明 `defaults.executor`。流程负责定义节点和任务，不指定项目运行时使用的 Agent。

当前任务派发按以下顺序确定 Agent：

1. 命令行显式 `--agent`。
2. 任务 `execution.agent` 中明确指定的值（`auto` 视为未指定）。
3. DSH 或 Codex 宿主识别结果。
4. 旧版任务的 `task.executor`（仅无 `execution` 配置时兼容）。
5. 项目 `agents.default`。

如果仍无法确定，CLI 在派发前报错，提示设置任务执行者、项目默认值或 `--agent`；不写入派发运行状态。

## 问题现象

在 VS Code 中执行 `lm-spec task dispatch <taskId>`，若任务登记为 `execution.mode: subagent`、`execution.agent: auto`，宿主识别结果为 `vscode-agent`。CLI 无法据此确定具体执行器，报错“无法确认当前 Agent，请使用 `--agent` 指定 copilot 或 dsh”，任务被记为 `blocked`，没有启动子代理。

## 已确认根因

1. `src/adapters/host.ts` 区分 DSH、VS Code 和未知宿主。`vscode-agent` 只说明运行环境是 VS Code，不能证明当前执行者一定是 Copilot；不要把它硬编码映射成 Copilot。
2. `src/nodes/agent.ts` 的 `selectDispatchAgent()` 当前选择显式 `--agent`、任务固定执行者、DSH 宿主；新式任务执行者为 `auto` 时不回退到 `task.executor`。项目或流程默认执行者没有传入该函数。
3. `src/cli/commands/task.ts` 的 `commandDispatch()` 先提交 `dispatchIntent`，再选择执行者。执行者缺失或不支持时，任务可能已进入 `running` 并创建运行记录，之后才被标记 `blocked`。
4. `assets/flows/front-end.yaml` 已有 `defaults.executor: copilot`；项目 `.spec/config.yaml` 配置有 `agents.default: copilot`。任务中的 `agent: auto` 不会自动使用这些默认值。

## 实施方案

### 执行者解析顺序

在 dispatch 时解析默认值并传给统一选择函数，优先级如下：

1. 命令行显式 `--agent`。
2. 任务中明确指定的 `execution.agent`（值为 `auto` 时视为未指定）。
3. 当前宿主为 DSH 时选择 `dsh`。
4. 旧式任务的 `task.executor`（仅当任务没有 `execution` 配置时，保持兼容）。
5. 当前流程的 `defaults.executor`。
6. 项目配置的 `agents.default`。

流程默认值比项目级默认值更具体；DSH 宿主自动选择优先于两者。不要更改 `vscode-agent` 的含义。

### 派发前校验

在调用 `dispatchIntent` 前完成执行者解析，并确认结果是当前支持的 adapter（`copilot` 或 `dsh`）。若执行者缺失或不受支持，返回包含建议操作的错误，不写入运行状态、不增加 runtime 记录，也不将任务改成 `blocked`。adapter 的真实启动失败仍按现有机制记录为 `blocked`。

### 代码范围

- `src/nodes/agent.ts`：扩展 `selectDispatchAgent()`，支持调用方传入配置默认执行者，保留既有优先级和旧任务兼容。
- `src/cli/commands/task.ts`：读取 `context.flow.defaults.executor` 与 `context.config.agents.default`，按优先级解析默认值；将执行者选择和 adapter 类型校验移到 `dispatchIntent` 之前。
- `test/`：优先在现有 CLI 生命周期测试中补集成用例；若需单元测试，新增专测 `selectDispatchAgent()` 的用例文件。不要重写或覆盖工作区已有改动。
- 不修改 `src/adapters/host.ts`、adapter 启动行为或 flow 默认配置。

## 验收标准

1. 宿主为 VS Code、任务执行者为 `auto`、流程默认执行者为 Copilot 时，解析到 `copilot` 并可进入正常派发路径。
2. DSH 宿主在任务没有固定执行者时仍解析到 `dsh`。
3. 显式 `--agent` 覆盖任务值和所有默认值；任务固定执行者覆盖宿主和默认值。
4. 流程默认值缺失时回退到项目 `agents.default`；均未配置且宿主无法确定执行者时，返回可操作错误。
5. 缺少或不支持执行者时，dispatch 不写 `dispatchIntent`，任务维持派发前状态且 runtime 记录数量不变。
6. adapter 已选定但启动失败时，现有 `blocked` 行为保持不变。
7. 新增测试覆盖上述优先级、默认值回退、非法执行者和账本状态不变；运行相关测试及项目全量 `npm test`。

## 验证与交付

- 运行新增/受影响的测试，再运行 `npm test`（包含构建与 Node 测试）。
- 检查 `git diff`，确认仅包含本任务所需的源码与测试变化；保留工作区已有的其他修改。
- 不要在本任务中派发其他 lm-spec 项目的子代理。当前安装的 `lm-spec` CLI 链接到此源码仓库，源码修改完成后使用本地构建结果验证。
