# 任务执行与 Agent 协作

## 职责与边界

该能力将已登记的编码 task 交给主 Agent 当前会话或宿主 Agent 会话执行，并把结果带回账本供主 Agent审查。任务结果、会话续接和状态观察由适配器协助；主 Agent 仍负责检查产物、审查和决定是否返工。

## 主要场景

### Inline 与 subagent 执行

- `inline`：当前主 Agent 按 task 简报执行。
- `subagent`：CLI 按任务记录调用所选 Agent 适配器，生成宿主可用的交接信息或启动方式。
- 派发返回本次 `runId`；执行者提交时必须携带该 ID。执行者可报告 `completed`，不能自行标记 `reviewed`。

### 等待子会话并审查

宿主支持主会话通知时，由宿主通知唤醒主 Agent；没有可用通知时，主 Agent 运行 `lm-spec flow wait` 轮询账本。等待命令默认不设超时，可以显式设置上限；它返回状态和 `nextActions`，不替主 Agent 决定或派发下一步。

### 返工与恢复

审查不通过会保留原 task 并生成返工记录。CLI 只有在适配器确认能续接原会话及原工作区时才继续；无法确认时将任务阻塞并提示，不自动新建会话。

## 执行交接时序

```mermaid
sequenceDiagram
    actor Main as 主 Agent
    participant CLI as lm-spec CLI
    participant Adapter as Agent 适配器
    participant Host as Copilot、DSH 或 Codex
    Main->>CLI: task dispatch
    CLI->>Adapter: 任务简报、资源声明、runId
    Adapter->>Host: 启动或生成宿主交接
    Host-->>Main: 执行结果或完成通知
    Main->>CLI: task submit（携带 runId）
    CLI-->>Main: 账本状态
    Main->>CLI: task review
```

## 宿主适配

| Agent | 当前接入方式 | 代码位置 |
|---|---|---|
| Copilot | VS Code/Copilot 会话启动、任务资源附件及 agentStop 门禁 | `src/adapters/copilot/` |
| DSH | headless 进程适配和原生子代理交接；DSH 插件属于宿主侧，不在 lm-spec 仓库中 | `src/adapters/dsh/` |
| Codex | `codex exec --json` 事件读取和通过原线程恢复 | `src/adapters/codex/` |

节点声明的技能正文、MCP 服务/工具名和任务资料会进入对应交接上下文。MCP 工具能否在宿主会话中调用还取决于宿主本身的配置，lm-spec 不将“声明了工具”当成“已调用成功”。

## 代码入口

| 位置 | 职责 |
|---|---|
| `src/tasks/` | task 创建、简报、派发、提交、审查、返工和状态推导 |
| `src/adapters/contract.ts`、`src/adapters/registry.ts` | 公共适配器契约与 Agent 注册表 |
| `src/adapters/{copilot,dsh,codex}/` | 各宿主启动、交接和会话恢复实现 |
| `src/orchestration/` | 账本快照、等待和流程变化判断 |
| `src/hooks/`、`src/adapters/*/hooks/` | 公共生命周期事件与宿主专属 hook |
| `src/runtime/` | CLI 与运行进程的 IPC 请求、响应和账本串行操作 |

