# Agent 适配

## 作用

Agent 适配层把 lm-spec 的任务交接转换为不同宿主支持的调用方式。任务账本仍由 lm-spec 管理；宿主负责创建执行会话和报告执行状态。

## DSH 原生子代理交接

在 DSH 主会话执行 `lm-spec task dispatch` 时，DSH 适配器生成 `lm_spec_start_subagent` 调用参数，携带完整任务简报、附加资料、可读取到的技能正文、MCP 服务/工具声明，以及 task、design 和本次 run 标识。子代理按简报回报进度并提交结构化结果；主 Agent 检查结果文件后执行 review。

DSH 插件宿主负责启动原生子代理，并在子代理结束时把通知排入发起会话。lm-spec CLI 不直接调用宿主的 `SessionController`。宿主状态只用于观察执行过程，不替代账本提交或主 Agent 审查。

## 资源与能力边界

已安装技能正文与 MCP 声明会传入交接提示，但 lm-spec 不会为每个子代理重新写入 MCP 配置。子代理是否继承 DSH 主会话的 MCP 工具取决于宿主行为，尚未验证；宿主未提供声明工具时，子代理应按 blocked 回报，不得假装调用成功。

## 多 Agent 分工

- 公共适配器契约和注册表位于 `src/adapters/`。
- Copilot 的 CLI 启动、资源附件和 Stop hook 位于 `src/adapters/copilot/`。
- DSH 的 headless 启动和原生子代理交接位于 `src/adapters/dsh/`。
- Codex 的 `exec --json` 启动、JSONL thread ID 解析和会话恢复位于 `src/adapters/codex/`。
- 宿主无关的流程事件订阅由 `src/hooks/` 提供；宿主专属事件翻译或安装代码保留在对应 Agent 目录下的 `hooks/`。

任务的技能和 MCP 由流程节点资源声明驱动。Copilot 会附加技能和参考文件；DSH 原生子代理收到含技能正文与 MCP 声明的交接提示；Codex 从 stdin 收到完整上下文。适配器不会假定某个 MCP 工具已在宿主会话中启用。
