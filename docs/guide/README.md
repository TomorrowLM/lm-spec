# lm-spec 项目指南

> 本指南帮助开发者和 Agent 先理解 lm-spec 的产品能力，再从业务场景定位源码。内容以当前工作树的 README、DESIGN、流程定义和实现为准；尚未接入 CLI 的新设计会明确标注。

## 项目概览

`lm-spec` 是一个面向项目团队和 AI Agent 的研发流程 CLI。项目负责人用它初始化团队流程与项目文档约定；成员在自己的电脑上接入 Agent、技能和 MCP；用户或主 Agent 再通过命令推进需求、方案、编码任务、审查、返工和文档交付。

项目的核心记录是需求目录中的 `tasks.json`。流程 YAML 描述阶段与门禁；主 Agent 负责需求判断、用户确认、任务审查和决定下一步；CLI 校验流程状态并维护账本；不同 Agent 由各自适配器接入。

## 能力关系图

```mermaid
flowchart LR
    Maintainer[项目维护者或成员] --> Setup[项目初始化与环境配置]
    MainAgent[用户或主 Agent] --> Workflow[需求与任务流程]
    Setup --> Resources[本机技能与 MCP 就绪]
    Workflow --> Execution[任务执行与 Agent 协作]
    Resources --> Execution
    Execution --> Workflow
    Workflow --> Docs[需求文档、验收证据与项目地图]
    Tools[本地 MCP 或 lm-spec 网关] --> Execution
```

## 能力地图

### 项目初始化与环境配置

- **解决的问题：** 让团队获得一致的流程、模板和项目约定，并让每位成员准备好自己的 Agent 与可用资源。
- **主要场景：** 首次 `init`、新成员 `setup`、切换个人或团队配置、升级内置模板、清理项目管理内容。
- **代码入口：** `src/project/init/`、`src/project/config/`、`src/project/sync/`、`src/cli/wizard/`。
- **相关设计：** [统一本机资源初始化与团队/个人流程切换](../design/2026-12-13-unified-resource-setup-design/index.md)。
- **详细说明：** [项目初始化与配置](capabilities/project-setup.md)。

### 需求流程与任务账本

- **解决的问题：** 将一次需求按已选流程推进，并保留节点、任务、依赖、确认和结果的权威状态。
- **主要场景：** 创建需求、调研和确认方案、拆分编码任务、检查下一步、完成阶段并交付。
- **代码入口：** `src/cli/commands/task.ts`、`src/controller/flow-state.ts`、`src/storage/ledger/`、`src/nodes/`。
- **相关设计：** [整体技术设计](../../DESIGN.md)。
- **详细说明：** [需求流程与任务账本](capabilities/requirements-workflow.md)。

### 任务执行与 Agent 协作

- **解决的问题：** 将账本中的编码任务交给当前会话或宿主子会话执行，并安全处理提交、审查、等待与返工。
- **主要场景：** inline/subagent 派发、等待子会话、主 Agent 审查、续接原会话返工。
- **代码入口：** `src/tasks/`、`src/adapters/`、`src/orchestration/`、`src/hooks/`。
- **相关设计：** [任务派发默认执行者](../design/2026-12-11-dispatch-agent-default-design/index.md)、[DSH 生命周期钩子适配](../design/2026-12-12-dsh-hooks-adapter-design/index.md)。
- **详细说明：** [任务执行与 Agent 协作](capabilities/agent-execution.md)。

### 项目地图与文档管理

- **解决的问题：** 按流程模板生成单次需求文档和验收材料，并维护帮助开发者快速理解业务与代码的项目地图。
- **主要场景：** 创建设计入口、生成任务结果和证据、更新能力说明与跨能力场景并确认写入。
- **代码入口：** `src/documents/`、`src/nodes/outputs.ts`、`src/nodes/document.ts`、`assets/templates/`。
- **相关设计：** [整体技术设计](../../DESIGN.md)。
- **详细说明：** [项目文档管理](capabilities/document-management.md)。

### MCP 工具接入

- **解决的问题：** 让 Agent 按项目和节点声明使用本地 MCP 或 lm-spec 聚合网关，并管理服务凭据。
- **主要场景：** 检查或迁移本机 MCP 配置、启动聚合网关、配置服务凭据、调用内置 lm-swagger。
- **代码入口：** `src/mcp/`、`src/resources/catalog/`、`src/resources/probe.ts`。
- **相关设计：** [统一本机资源初始化与团队/个人流程切换](../design/2026-12-13-unified-resource-setup-design/index.md)、[整体技术设计](../../DESIGN.md)。
- **详细说明：** [MCP 工具接入](capabilities/mcp-tooling.md)。

## 跨能力场景

| 场景 | 涉及能力 | 说明 |
|---|---|---|
| 从创建需求到交付 | 需求流程、Agent 执行、文档管理 | 见[需求流程与任务账本](capabilities/requirements-workflow.md)中的端到端流程。 |
| 新成员在新电脑继续开发 | 项目配置、MCP 工具接入、任务执行 | 先 `lm-spec setup` 准备本机资源，再从项目账本的下一步继续。 |

## 当前边界

- 项目地图统一使用 `docs/guide/`（可由 `output.guide` 改写）：`README.md` 是能力地图入口，`glossary.md` 记录共享术语，`capabilities/` 按能力拆分说明，`scenarios/` 记录跨能力场景。
- 能力或场景文档可按业务需要使用业务流程图、状态机图和时序图；图只在确实能解释业务步骤、状态变化或参与者交互时添加。
- `lm-spec guide preview/apply` 负责确认后写入项目地图；流程 doc 节点只在应用其声明的 README 输出时推进。
- MCP 配置探测主要判断 Agent 配置中是否存在服务名，不等于已连接或工具调用成功。

