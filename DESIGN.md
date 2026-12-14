# lm-spec 设计文档

> 状态：设计稿 v1，2026-12-06 头脑风暴定稿。
> 定位：面向业务项目「文档化研发」的独立 Spec 驱动开发 CLI。
> 本文记录目标、决策依据、技术架构、配置模型、状态模型、命令面与实施路线，作为后续实现的唯一设计基准。

## 0. 一句话说明

`lm-spec` 用一套 YAML 可定制的流程，把「需求调研 → 技术方案 → 实施计划 → 人工确认 → 编码 → 测试验收 → 功能说明同步」串成可查询、可恢复、可审计的闭环，并把多 Agent 任务编排能力内置到 CLI，不依赖 MCP。

## 1. 背景与目标

### 1.1 要解决的问题

- AI 参与研发时，需求边界、技术决策、任务进度和验收结论缺少统一落盘位置，容易丢上下文、重复返工，甚至出现「声称已完成但无证据」。
- 已有方案各有侧重，但都不完全贴合个人跨类型项目：
  - `D:/孚嘉/code/agent-skills` 的 SDD 偏团队多人契约门禁（接口、表结构、状态机、RBAC），规则体系较重。
  - OpenSpec 偏「变更目录 + 归档 + delta 合并」，流程轻量但缺少技能与验收编排。
  - `D:/LM/lm-skills/.archived/page-development-workflow` 覆盖页面六阶段，但绑定前端页面场景。
- `D:/LM/lm-ai-future/front/mcp/lm-agent-orchestrator` 提供了可用的任务编排能力，但依赖 MCP，子任务完成协议与子聊天启动都绑定 VS Code/Copilot。

### 1.2 目标

1. 独立 CLI，`lm-spec init` 一步为项目接入 Spec 体系（项目指令、文档模板、配置骨架），并核对声明的技能与 MCP 是否真实可用。
2. 适用范围覆盖前端、后端、编辑器插件、Windows 桌面应用等通用软件项目，页面开发作为专项流程参考。
3. 通过 YAML 定制场景：流程节点、依赖、前置技能/MCP/工具、输出目录与文件命名格式。
4. 把任务编排能力内置进 CLI：任务账本、状态、结果、返工、审查由 CLI 管理，`tasks.json` 不再要求 MCP 在线。
5. 支持两类执行宿主：Copilot（VS Code 子聊天）与 DSH（首版 headless CLI）。
6. 长期功能说明与单次需求过程文档双轨维护，需求完成后同步回功能说明。

### 1.3 非目标（首版明确不做）

- 不做节点插件的安装、卸载与运行中热卸载；首版节点类型内置。技能可按需补装到项目或公共目录（`skill install`）；MCP 可按用户指定的宿主与位置写入配置（`mcp config`），但不下载或启动服务本体。
- 不提供新增场景模板或节点依赖的命令；用户编辑流程 YAML 后，可主动将资源声明同步到 `config.yaml` 的 `flowResources`。
- 不做 DSH 可视化拓扑界面；首版只通过 CLI 管理 DSH 任务。
- 不下载也不启动 MCP 服务本体；配置只在用户执行 `mcp config`（默认即写入，`--preview` 只看预览）时写入指定宿主，探测与 `init` 本身不改任何宿主配置。
- 不强制接管 Git Hooks 与 CI；`check` 先作为可手动/可选接入的门禁命令。
- 不依赖 DSH `goal/changed` 或 `workflow/phase` 事件判定节点完成；首版以「结果回写 + 主 Agent 审查」为准。

## 2. 决策记录

以下结论来自本次头脑风暴，实现时不应随意偏离；如需调整，先更新本节。

| 序号 | 议题 | 决定 | 理由 |
| --- | --- | --- | --- |
| 1 | 交付形态 | 独立工具：流程 + CLI + 模板 + 校验门禁 | 只写方法论文档无法约束执行；只改现有仓库会受既有规则牵制 |
| 2 | 与 OpenSpec 关系 | 借鉴理念、独立实现 | 可自由定义目录、状态与门禁，同时保留 specs/changes/archive 的分层优点 |
| 3 | 适用范围 | 提供通用 `standard` 和前端专项 `front-end` 流程模板 | 覆盖前端、后端、插件、Windows 应用工具；由用户选择启用 |
| 4 | 复杂度处理 | 按任务复杂度分级 | 完整需求走全部门禁，小改动走精简记录，避免流程成本压过收益 |
| 5 | 使用方式 | AI 主导，人也可用 CLI | 自然语言驱动为主，命令行保证可核查与可恢复 |
| 6 | CLI 定位 | 项目文档开发用 | `init` 提供 `AGENTS.md` 管理段、内置流程、技能和文档模板，由用户选择并确认 |
| 7 | 文档组织 | 双轨：长期功能说明 + 单次需求过程 | 需求完成后需要沉淀「现在系统是什么样」，而不只留下过程记录 |
| 8 | 任务编排 | 内置到 CLI | `tasks.json` 由 CLI 管理，去掉 MCP 强依赖 |
| 9 | Copilot 多窗口 | 可由 CLI 实现 | CLI 直接调用 `code chat`，与原 MCP 的启动方式等价 |
| 10 | DSH | CLI 管理账本与流程；宿主插件提供子代理完成通知 | 参考 `dsh-task-orchestrator` 的会话能力，但 `tasks.json` 仍是唯一任务状态源 |
| 11 | 确认节奏 | 按复杂度合并确认 | 重要内容仍逐一确认，但不让需求、拆分、执行方式反复问同一件事 |
| 12 | 功能说明更新 | 自动整理 + 展示变更 + 用户确认 | 减少人工遗漏，同时保留人类决定权 |
| 13 | 审查归属 | 统一由主 Agent 审查后才 `reviewed` | 子 Agent 自报完成只代表交付结果，不代表验收通过 |
| 14 | MCP 前置 | YAML 声明要求，`init` / `setup` / `doctor` 核对 Agent 配置中的服务名；缺失时可按指定宿主与位置写入配置 | setup 只写配置、不连接服务验证工具；本机不可用项不进入 user 可用清单和执行缓存，团队流程声明保留 |
| 15 | 定制方式 | 内置默认 + 项目覆盖 | 开箱可用，定制内容归项目所有；升级保留定制并提示内置模板变化 |
| 16 | 架构路线 | 独立 CLI + 通用核心 + 执行适配器 | 边界清晰，后续增加 DSH 界面或其他宿主时复用核心 |
| 17 | 命名与位置 | `lm-spec`，`D:/LM/lm-spec` | 与既有工具仓库区隔，避免与 `agent-skills` 冲突 |
| 18 | 结果回写 | 固定结论格式 + 结果文件非空 | 参考 `dsh-task-orchestrator` 的 `outputSchema`；自由文本报告无法可靠判定完成 |
| 19 | 运行方式 | CLI 配合按需启动的账本运行进程 | CLI 命令退出后 Agent 可继续执行；主 Agent 可再查询或有界等待账本状态，中断后先核对状态 |
| 20 | 宿主信息 | 各执行宿主的 MCP 配置位置与写法记录在独立的 `assets/agents.yaml` | 写入与探测读同一份事实；新增宿主或位置变化改 YAML，不改代码 |
| 20 | 返工迭代 | 沿用任务 ID，记录每次迭代，确认能恢复原会话才继续 | 无法确认时暂停并提示，不自动新建会话 |
| 21 | 首版与初始化 | 首版包含 Copilot、DSH 执行及返工；已有项目文件直接使用，不覆盖 | 保留已有配置和内容 |
| 22 | 初始化资源选择 | 用户选择并确认流程、技能、文档放置与 MCP；实验期 `AGENTS.md` 只选「注入（不存在时创建）」或「不注入」 | 保留特殊项目的可控性；注入项目仍可读取 lm-spec 指引 |
| 23 | 流程资源同步 | 用户手动编辑可定制的流程 YAML，主动执行同步命令，将文件中的技能和 MCP 声明同步到 `config.yaml` 的 `flowResources` | 以实际流程文件为准，不通过新增依赖命令改写模板 |
| 24 | 初始化与资源记录 | `.spec/config.yaml` 保存团队推荐资源与流程声明（进 Git），`.spec/user.yaml` 保存本机可用资源和个人覆盖（不进 Git） | setup 只更新 user 的 `resources.skills/mcps`；缺失资源不进入执行缓存，但团队流程模板保留声明；不保存个人身份信息或 MCP 凭据 |
| 25 | 公共变量 | 支持项目级及流程级变量，使用不同前缀引用 | 在多个流程或同一流程中复用配置，避免同名歧义 |
| 26 | 文档根目录 | 初始化时配置项目生成文档的统一根目录 | 需求、功能说明及验收等文档按该目录组织 |
| 27 | 功能说明组织模式 | 初始化时由用户选择按页面或按模块组织，团队默认写入 `config.yaml`，个人可在 `user.yaml` 覆盖 | 适应页面项目和后端、插件、桌面工具等不同项目 |

## 3. 技术架构

采用「独立 CLI + 流程中控 + 执行适配器」架构。用户/主 Agent 发起命令并负责需求判断、确认和审查；流程中控根据流程定义和账本检查门禁、计算状态与下一步动作，再由主 Agent 决定下一条命令。DSH 子代理完成时可由 DSH 插件通知发起会话；没有可用通知时，主 Agent 用 `flow wait` 有界轮询账本。

```mermaid
flowchart TB
    User["用户 / 主 Agent<br/>确认、审查与决定下一步"] <-->|命令 / 状态、nextActions| CLI["lm-spec CLI"]
    CLI <-->|流程定义、账本快照 / 状态、nextActions| Controller["流程中控<br/>CLI 命令逻辑 + controller/orchestration"]
    Controller -->|计算依赖与节点状态| FlowState["流程状态与门禁<br/>ready、waiting、blocked 等"]
    Controller -->|汇总所属 task 与依赖| Tasks["任务管理<br/>派发、提交、审查、返工"]
    Controller -.->|输出可执行动作<br/>由主 Agent 经 CLI 选择执行| Executor["节点执行器"]
    CLI <-->|执行节点命令 / 执行结果| Executor
    CLI <-->|task 命令 / 状态| Tasks
    Executor --> Local["内置节点<br/>文档、确认、检查"]
    Executor --> AgentNode["Agent 任务节点"]
    AgentNode --> Adapter["Agent 适配层"]
    Adapter --> Copilot["Copilot 适配器"]
    Adapter --> DSH["DSH 适配器"]
    Adapter --> Codex["Codex 适配器"]
    Copilot --> VSCode["VS Code / Copilot Chat"]
    DSH --> Harness["DSH headless / 原生子代理交接"]
    Codex --> CodexCLI["Codex CLI exec --json / resume"]
    VSCode -.->|进度与结论经 CLI 提交| Ledger
    Harness -.->|进度与结论经 CLI 提交| Ledger
    CodexCLI -.->|进度与结论经 CLI 提交| Ledger
    DSHPlugin["DSH 插件（宿主侧，非 lm-spec）"] -.->|子代理完成时通知主会话| User

    CLI -->|加载| Config["项目配置与流程定义"]
    CLI <-->|账本查询或操作 IPC / 返回快照| Runner["按需运行进程<br/>处理账本请求"]
    Runner <-->|读取与写入| Ledger[("tasks.json<br/>nodes / tasks / runtimes")]
    Controller -.->|经 CLI / IPC 获取和同步状态| Runner
    CLI <-->|主 Agent 调用 flow wait / 返回状态和 nextActions| Waiter["编排等待器<br/>有界轮询 tasks.json"]
    Waiter -->|读取状态| Ledger
    CLI -->|成功提交账本操作后发布| CoreHooks["公共生命周期事件总线"]
    CoreHooks --> Subscribers["显式注册的订阅者"]

    CLI --> Init["项目初始化"]
    Init -->|用户选择| Builtins["内置流程、技能与文档模板"]
    Init -->|用户选择| AgentsFile["AGENTS.md 注入或跳过"]
    Init -->|建立或更新| InitConfig["项目配置"]
    Init --> MCPWrite["MCP 配置向导"]
    Hosts["宿主清单 agents.yaml"] -->|定位宿主配置| MCPWrite
    Local --> Docs["文档管理"]
    Builtins --> Templates["流程与文档模板"]
    Templates --> Docs
    Docs --> Files["项目文档"]
    FutureUI["后续可视化界面"] -.-> CLI
```

图从上到下按「用户/主 Agent → CLI → 流程中控」排列，双向箭头表示命令和结果经同一条关系往返。一般命令通过 IPC 向运行进程查询或提交账本操作；运行进程返回 `tasks.json` 快照给 CLI，再由 CLI 把流程定义和快照交给中控。账本包含节点、task 与 runtime 状态。中控按 task 状态聚合所属节点，结合依赖关系计算节点状态和 `nextActions`；CLI 将结果返回同一个主 Agent，由主 Agent 决定下一条命令。因此 IPC 与中控有关联，但它只连接 CLI 和账本运行进程，不是中控本身。`flow wait` 是另一条路径：主 Agent 发起 CLI 命令，等待器有界轮询账本，CLI 再将等待结果、状态快照和 `nextActions` 返回同一个主 Agent；等待器不会自行推送消息或决定下一步。中控由 CLI 命令处理和 `controller/`、`orchestration/` 模块共同实现，不是自动派发任务的常驻进程；运行进程只处理账本请求，连续空闲后自行退出（见 §7.4）。图中的「DSH 插件（宿主侧，非 lm-spec）」负责启动 DSH 原生子代理，并在完成时把通知排回发起会话；通知只唤醒主 Agent。之后仍由主 Agent 查询账本、提交结果并审查；lm-spec 不直接调用宿主的 `SessionController`。

### 3.1 分层职责

| 层次 | 职责 |
| --- | --- |
| CLI 入口 | 提供初始化、需求、流程、任务、确认、检查命令；人和 Agent 使用同一套命令 |
| 运行进程 | 按需启动，通过 IPC 接收 CLI 的账本查询和变更请求，串行校验并返回状态或持久化变更；不自动派发节点。端点按工作区派生，lock 文件记录 pid 与 token，重复启动会被拒绝 |
| 项目初始化 | 展示内置资源并由用户选择确认；按用户选择接入或跳过 `AGENTS.md` 管理段，为缺失的项目配置建立骨架 |
| 配置解析 | 合并内置默认与项目覆盖，解析输出路径、命名格式与适配器参数 |
| 编排协调 | 从账本与流程定义生成节点/任务快照；确定性地判断是否有可继续动作，不替主 Agent 做需求判断 |
| 编排等待器 | 主 Agent 通过 CLI 调用 `flow wait`；等待器在命令期间有界轮询账本，忽略只改变进度文字和时间戳的心跳；CLI 将等待原因、状态快照和 `nextActions` 返回给主 Agent，不主动推送或决定下一步 |
| 公共生命周期事件 | `hooks/` 定义事件类型、订阅与分发；账本持久化成功后发布节点、任务和流程事件，订阅失败不回滚账本 |
| 文档管理 | 创建需求目录、维护功能说明、记录验收证据、提供文档定位与互链 |
| 流程中控 | 由 CLI 命令逻辑与 `controller/`、`orchestration/` 协作，判断依赖、汇总状态并返回 `nextActions`；主 Agent 决定下一条命令，不自动派发 |
| 任务管理 | 创建任务、维护状态、关联任务规格与结果文件、记录审查与返工 |
| 节点执行器 | 执行文档处理、人工确认、检查、Agent 任务等具体工作，只返回结果 |
| Agent 适配器 | 把统一的任务请求映射到具体宿主能力，并声明实际支持范围 |
| 宿主钩子适配 | `adapters/<agent>/hooks/` 安装或转换特定宿主钩子；它与公共生命周期事件订阅分开，按各宿主实际能力实现 |
| 存储层 | 账本与文档文件；提供跨进程安全写入与工作区路径校验 |

下面按实际执行顺序自上而下展示。主 Agent 位于最上方，中控位于主 Agent 与具体节点执行之间；中控读取流程定义和任务账本来计算状态及下一步动作。运行进程单独作为账本写入服务，不承担自动调度职责。

源码按上述职责拆分：`cli/` 提供命令入口，`runtime/` 承担进程通信与锁，`controller/` 负责账本规则和流程状态推导，`orchestration/` 汇总主会话所需状态、实现等待器并同步节点状态，`tasks/` 包含任务创建、标识、状态查询、资源交接与续接判断，`nodes/` 包含 Agent 启动、确认、文档推进及产物检查。公共 `hooks/` 在 ledger 操作成功后发布宿主无关事件；可通过 npm 子路径 `lm-spec/hooks` 订阅。Copilot、DSH、Codex 的宿主专属实现分别位于 `adapters/copilot/`、`adapters/dsh/`、`adapters/codex/`，公共适配器注册表负责按名称创建实现。Copilot 处理 VS Code 聊天和 agentStop hook，DSH 处理 headless 启动及原生子代理交接，Codex 处理 JSONL 会话 ID 和 `exec resume`。公共事件不代表宿主有同名原生事件；只有适配器明确支持的能力才可调用。DSH 的 `SessionController` 通知仍由 DSH 插件宿主执行，lm-spec 只构造交接协议。运行进程串行修改账本；流程推进仍由主 Agent 按流程定义处理。

当前源码目录如下。npm 命令只从 `bin/lm-spec.js` 进入，再调用 `src/cli/index.ts` 的构建产物；模块搬迁后不保留旧路径的转发文件。构建先清理 `dist/`，避免旧编译入口混入安装包。

```text
src/
├── adapters/                 # 多 Agent 公共契约与注册表
│   ├── contract.ts           # 适配器、会话与任务交接契约
│   ├── registry.ts           # 按 Agent 名称注册与创建适配器
│   ├── host.ts               # 宿主环境识别
│   ├── shared/process.ts     # 公共子进程与路径工具
│   ├── copilot/              # VS Code Copilot 适配器
│   │   ├── adapter.ts
│   │   ├── launcher.ts
│   │   └── hooks/stop.ts     # Copilot agentStop 安装器
│   ├── dsh/                  # DSH 适配器
│   │   ├── adapter.ts
│   │   ├── launcher.ts
│   │   └── hooks/subagent-handoff.ts
│   └── codex/                # Codex CLI 适配器
│       ├── adapter.ts
│       ├── launcher.ts
│       └── hooks/jsonl.ts    # JSONL 事件与 thread_id 识别
├── cli/
│   ├── commands/             # 命令处理
│   └── wizard/               # 初始化和资源配置向导
├── controller/               # 流程状态和账本操作规则
├── hooks/                    # 宿主无关的公共生命周期钩子
│   ├── lifecycle.ts          # 节点、任务与流程事件类型
│   ├── registry.ts           # 订阅和分发
│   └── index.ts              # npm 公共入口
├── orchestration/
│   ├── flow-sync.ts          # 从流程和任务状态同步节点状态
│   ├── coordinator.ts        # 汇总节点、任务状态与下一步动作
│   ├── types.ts              # 编排快照与等待结果类型
│   └── waiter.ts             # 无通知 API 时有界轮询账本
├── documents/
│   ├── design/               # 需求上下文与文档路径
│   ├── features/             # 长期功能说明
│   └── templates/            # 文档模板渲染
├── mcp/
│   ├── config/               # MCP 配置解析与写入
│   ├── credentials/          # 凭据管理
│   ├── gateway/              # 聚合网关
│   └── servers/lm-swagger/   # 内置 Swagger MCP
├── nodes/                    # 流程节点操作
├── project/
│   ├── clean/                # 项目初始化内容清理
│   ├── config/               # 项目配置与合并缓存
│   │   ├── cache.ts          # 合并后配置与流程缓存
│   │   ├── flow-resources.ts # 流程资源过滤与字段顺序
│   │   └── types.ts          # 配置与流程定义类型
│   ├── init/                 # 项目初始化
│   └── sync/                 # 团队配置与流程同步
├── resources/
│   ├── agents/               # Agent 清单与宿主配置位置
│   ├── catalog/              # 技能和 MCP 来源清单
│   └── skills/               # 技能发现和安装
├── runtime/                  # 运行进程、客户端、通信和锁
├── storage/
│   └── ledger/               # 账本文件读写与结构
└── tasks/                    # 任务创建、状态、标识和返工
    └── state.ts              # 任务运行记录、会话与返工状态查询
```

```mermaid
flowchart TB
    MainAgent["用户 / 主 Agent<br/>确认、审查与决定下一步"] <-->|命令 / 状态、nextActions| CLI["lm-spec CLI"]
    CLI <-->|流程定义、账本快照 / 状态、nextActions| FlowControl["流程中控<br/>CLI 命令 + controller/orchestration"]
    FlowControl -->|根据流程与账本计算| State["节点状态、依赖、门禁<br/>以及可执行的下一步"]
    State -->|节点就绪：由主 Agent 经 CLI 执行| Phase["阶段节点<br/>调研、方案、检查"]
    State -->|等待确认：由用户确认| Approval["确认节点<br/>确认或拒绝"]
    State -->|编码节点：按已登记 task 执行| Tasks["任务管理<br/>依赖、并行范围与运行记录"]
    State -->|执行中或未确认：观察状态| Observe["等待与状态查询"]
    State -->|文档节点就绪| DocNode["功能说明<br/>preview / 确认 / apply"]

    Phase --> PhaseMode{"阶段执行方式"}
    PhaseMode -->|inline| PhaseInline["主 Agent 执行阶段"]
    PhaseMode -->|subagent| PhaseChild["按节点声明交给子代理"]
    PhaseInline -->|写入阶段产物| Complete["node complete<br/>校验 outputs 并记录"]
    PhaseChild -->|主 Agent 检查产物| Complete
    Approval -->|通过 CLI 记录确认结论| Runner
    DocNode -.->|确认后经 CLI 记录| Runner
    Tasks -->|主 Agent 调用 dispatch| Mode{"task 执行方式"}
    Mode -->|inline| Inline["当前主 Agent 执行"]
    Mode -->|subagent| Adapter["Agent 适配器<br/>Copilot / DSH / Codex"]
    Adapter --> Host["宿主子会话执行"]
    Inline --> Submit["task submit<br/>提交结论、结果文件和 runId"]
    Host --> Submit
    Submit --> Review{"主 Agent review"}
    Review -->|通过| Reviewed["reviewed<br/>依赖任务可继续"]
    Review -->|需返工| Rework["记录返工要求并关联原 task"]
    Rework --> Resume{"能确认续接原会话？"}
    Resume -->|能| Continue["续接原会话执行返工"]
    Resume -->|不能| Pause["暂停并提示主 Agent"]
    Continue --> Submit

    CLI -->|加载| FlowDef["流程定义<br/>节点、依赖、执行规则"]
    CLI <-->|账本查询或操作 IPC / 返回快照| Runner["按需运行进程<br/>串行校验和写入"]
    FlowControl -.->|经 CLI / IPC 获取和同步状态| Runner
    Runner <-->|读取与写入| Ledger[("tasks.json<br/>nodes / tasks / runtimes")]
    Complete -.->|经 CLI 和 IPC 写入| Runner
    Submit -.->|经 CLI 和 IPC 写入| Runner
    Reviewed -.->|经 CLI 和 IPC 写入| Runner
    Rework -.->|经 CLI 和 IPC 写入| Runner
    Observe -->|主 Agent 调用 flow wait| Waiter["编排等待器<br/>有界轮询账本"]
    Waiter -->|读取状态| Ledger
    CLI <-->|flow wait 请求 / 状态快照与 nextActions| Waiter
    DSHPlugin["DSH 插件（宿主侧，非 lm-spec）"] -.->|子代理完成时通知主会话| MainAgent
    Phase --> Files["需求、方案、结果、返工与验收文档"]
    Rework --> Files
    CLI -->|操作提交后发布| Lifecycle["公共生命周期事件总线"]
    Lifecycle --> Subscribers["显式注册的订阅者"]
```

图中的阶段执行、确认、任务、等待和返工是中控计算出的不同处理场景；具体步骤由同一个主 Agent 根据流程、用户确认和 CLI 返回结果发起。一般命令通过运行进程的 IPC 查询或更新 `tasks.json`；CLI 将返回的账本快照与流程定义交给中控。中控消费其中的节点、task 与 runtime 状态，结合流程依赖、节点类型及执行规则计算节点聚合状态和 `nextActions`。因此，IPC 支撑中控获取和提交账本状态，但不是中控的一部分。节点结果由 CLI 通过运行进程校验并写入账本；主 Agent 审查通过才可标记 `reviewed`。确认、检查与文档节点由 CLI 调用相应内置节点能力处理，不要求经过 Agent 适配器。`flow wait` 则由主 Agent 通过 CLI 主动调用等待器；等待器直接有界轮询账本，并把等待原因和状态快照交回 CLI，再返回主 Agent。它不主动通知或推进主会话。DSH 插件位于 DSH 宿主侧，不属于 lm-spec；它可以把子代理完成通知排回发起会话，但同样不能替主 Agent 审查或自动推进流程。进程通信、账本串行写入与中断恢复见 §7.4。

### 3.2 架构要点

1. **中控不是独立 Agent 或后台调度器**：它由 CLI 命令逻辑与 `controller/`、`orchestration/` 模块实现；按需运行进程只处理账本操作，不自动派发节点。
2. **节点只报告结果，不决定走向**：节点回答「这个工作怎么做」，中控计算「依赖是否满足、当前可做什么」，主 Agent 决定下一条命令并审查结果。
3. **账本是唯一权威来源**：节点状态与任务状态写在同一份 `tasks.json`，避免两份记录互相矛盾。
4. **三类事实严格区分**：启动命令成功、执行者自报完成、审查通过。只有第三类允许解锁下游任务。
5. **按宿主选择唤醒方式**：DSH 宿主侧插件可把子代理完成通知排回发起会话；没有可用通知时由 `flow wait` 有界轮询账本。两者都只唤醒主 Agent，不替它判断结果。
6. **适配器声明能力**：支持哪些操作要明确列出；未知能力不得默认支持，缺失时给出可操作的提示。
6. **首版节点内置，插件化留白**：保留节点接口边界，但不做插件安装与热卸载。

### 3.3 与现有实现的关系

| 能力 | 来源 | 处理方式 |
| --- | --- | --- |
| 任务字段、结果文件推断、返工记录、结果轮询兼容 | `lm-agent-orchestrator` 的 `task-store` | 抽取为 CLI 核心模块，去掉 MCP 依赖 |
| 子聊天启动参数 | `open-task-chats/chat-launcher.ts` | 迁移到 Copilot 适配器；连续启动被合并进同一会话的问题需实测 |
| 中控 / 节点 / 适配器分层、状态 JSON 思路 | `dsh-task-orchestrator` 拓扑编排方案 | 作为架构参考，不直接复用其 Web 侧栏 |
| DSH 执行入口 | 本机 `dsh 0.2.2-rc.3` 的 `headless` profile | 作为首版 DSH 适配器基础 |
| 分级分流、评审闸门、拆分闸门 | `spec-driven-dev`、`.archived/page-development-workflow` | 借鉴理念，规则集按个人场景重定义 |
| 跨进程锁、任务 `dependsOn`、审批节点、功能说明 preview/apply | 现有实现均无 | 新设计 |
| 结构化结论与「自报成功但摘要为空即未完成」 | `dsh-task-orchestrator` `src/host.ts` 的 `outputSchema` 与结果校验 | 纳入 `submit` 协议，并追加结果文件非空校验 |

`dsh-task-orchestrator` 的判定属于「执行者自报 + 格式校验」，没有独立审查层，也没有人工确认节点（仅支持主会话与子代理两类节点）。`lm-spec` 保留它的结构化结论思路，但在此之上增加主 Agent 审查与 `approval` 节点。

## 4. 项目结构与初始化

### 4.1 `init` 职责

`lm-spec init` 在业务项目内完成：

1. 检查已有 `AGENTS.md`、项目配置、技能与模板，展示可用的内置默认模板。
2. 用户先选择内置模板（例如 `front-end`），再从模板建议的流程、技能及 MCP 中选择要接入的资源。
3. 汇总「流程声明 + 用户选择」的技能与 MCP，逐项探测本机是否可用；预览输出 `resources`（查过哪些位置）和 `actions`（需要用户做什么）。本次推荐资源写入团队 `config.yaml`，本机实际可用资源写入个人 `user.yaml`；缺失资源不删团队节点声明。
4. 根据选择生成候选流程、配置及文档内容；用户指定项目文档统一根目录，选择功能说明按页面或按模块组织，并选择 `AGENTS.md` 处理方式。实验期只有两种选择：注入 lm-spec 管理指引（已有文件注入标记段，不存在时创建）或不注入（完全不改文件）；不提供沿用、创建整份模板等其他处理方式。init 总会把包内公共技能 `lm-spec` 覆盖写入公共技能目录；该技能不保存项目配置快照，运行时读取当前项目的合并缓存。普通技能安装仍遵守已有文件不覆盖。注入把标记段放在 `AGENTS.md` 文件开头（长文档末尾的指引容易被模型忽略，CLI 自举引导须最先被读到），用户原有内容整体保留在标记段之后；标记内不覆盖用户内容，重复注入不重复追加，已有标记段位置不动；已存在文件通过预览合并确认后才改写。
5. 展示拟生成内容、目标路径和沿用的已有文件，等待用户确认；确认后写入团队推荐配置、节点资源索引与个人本机资源清单。`config.yaml` 保存本次选择的推荐资源，`user.yaml` 保存本机探测可用的技能和 MCP；已有新格式个人配置保留其他字段，仅更新 `resources.skills/mcps`。
6. 建立所需的缺失文档目录，探测可用执行宿主（VS Code CLI、`dsh`），并报告初始化结果和未接入项。

如果已选择并可用的资源包含 GitNexus 技能或 MCP，初始化完成后单独选择是否解析项目。交互终端会询问；非交互调用使用 `--gitnexus-index yes|no`，未选择时返回待处理状态。`init` 默认执行初始化，但 `--gitnexus-index` 未显式传 `yes` 时不会解析。所选 GitNexus 资源缺失时，先按提示补齐，再重新选择。

选择解析后先检查固定版本 `gitnexus@1.6.12` 是否可用；需要下载时单独询问，非交互调用使用 `--gitnexus-download yes|no`。解析命令为 `npx gitnexus@1.6.12 analyze --index-only`，在项目根目录执行；登记仓库并可能更新 `.git/info/exclude`。本机核实的 1.6.12 版本不会通过该选项注入 `AGENTS.md`、`CLAUDE.md` 或技能文件。下载或解析失败分别报告，已完成的初始化文件保留。GitNexus 技能、MCP 配置与 CLI 程序是不同资源，技能或 MCP 可用不代表 CLI 程序已经缓存。禁止 npm 下载 CLI 包不等于整个解析过程离线：GitNexus 运行中可能尝试获取数据库扩展；扩展不可用时即使解析进程成功，也应查看输出中有关搜索能力的提示。

**索引目录**：GitNexus 的默认目录名 `.gitnexus` 是写死常量，CLI 没有 `--storage-path` 参数，`.gitnexusrc` 也不含存储路径键；但它的 `resolveStoragePath` 会优先采纳 `GITNEXUS_STORAGE_PATH`，并在 `analyze` 结束时把解析到的路径写回全局注册表 `~/.gitnexus/registry.json`。

默认不注入该变量，索引落在 GitNexus 原生位置 `<项目根>/.gitnexus`。这样 clone 后无论执行 `lm-spec init` 还是直接 `gitnexus analyze` 都指向同一目录，多人协作不需要"所有人都必须走 init"的隐性约定。`--gitnexus-storage <项目内相对路径>` 才注入变量改到别处；路径必须落在工作区内，超出的输入直接报错而不静默改写；传 `.gitnexus` 等同省略该参数。不要把索引放在 `.spec` 下，因为 `lm-spec clean` 会删除整个 `.spec` 目录。

指定自定义位置后，因为路径记在按仓库生效的注册表里，之后单独运行 `gitnexus analyze`、`status`、`clean` 以及 MCP 工具都会沿用同一目录，不需要再设环境变量；变量只影响本次子进程，不污染调用方 shell，也不波及其它仓库。代价是注册表位于用户主目录、不进 Git，换机器或重装后需重新 init；索引本体同样不进 Git（含本机绝对路径且体积大），每人 clone 后都要自建索引。项目根若残留旧 `.gitnexus`，init 只在 warnings 中提示手动删除，不自动迁移也不自动清理：`gitnexus clean` 只会删除注册表指向的索引。

### 清除初始化产物

`lm-spec clean` 撤销 `init` 生成的文件和内容，与 init 对称：默认直接删除，加 `--preview` 只输出预览；已不存在的内容自动跳过，可重复运行。范围按文件系统探测，不依赖额外记录，覆盖三类：

- **项目 `.spec` 目录**：连同 `config.yaml`、`user.yaml`、`flows/`、`templates/` 整体递归删除。
- **`AGENTS.md` 的 lm-spec 标记段**：标记配对时只移除 `<!-- lm-spec:begin/end -->` 之间内容并保留用户其余文字，移除后为空则删文件；文件逐字等于 init 模板时判定为纯 init 新建并整删；标记不完整或顺序异常时拒绝并提示手工修复，绝不猜删（与 init 的注入校验一致）。
- **项目外公共技能 `~/.agents/skills/lm-spec`**：位于用户目录、影响本机所有 lm-spec 项目，默认删除并在预览显著提示；`--keep-shared` 可只清项目内、保留公共技能。

删除 `.spec` 时若其中存在 `.gitnexus` 索引，clean 会先从 GitNexus 全局注册表 `~/.gitnexus/registry.json`（或 `GITNEXUS_HOME`）按仓库绝对路径注销本仓库条目，避免留下指向已删目录的悬空记录；其余仓库条目原样保留。clean 不处理 `docs/`（其中多为 `start`/`task` 之后的真实文档）、`.git/info/exclude` 与项目根 `.gitnexus`；如需清理 GitNexus 索引本体，使用 `gitnexus clean`。


GitNexus 1.6.12 声明的 Node.js 版本要求为 `^22.18.0 || >=24.11.0`；项目能运行 lm-spec 不代表当前 Node.js 一定满足 GitNexus 的要求。资源清单中新生成的 GitNexus MCP 配置也固定使用 1.6.12，已有的宿主配置不会自动改写。

资源存在性判定只读本地文件：技能看项目 `.agents/skills/<名>/SKILL.md` 或公共 `~/.agents/skills/<名>/SKILL.md`；MCP 看宿主配置里是否出现该服务名，查哪些文件、按哪个键或段解析全部来自宿主清单（见 §4.2），与 `mcp config` 的写入目标同源。允许注释的 JSON 按去注释后解析。只读服务名，不连接服务、不读凭据；探测本身不改任何配置。

探测判定为缺失，表示技能目录或 Agent 配置中没有该资源。init 保留团队流程副本与节点依赖声明；缺失资源不会写入本机 `user.yaml` 的可用清单，因此生成的执行缓存会过滤对应节点依赖。`setup` 按团队 `config.yaml` 的推荐清单补装技能、配置 MCP，再重新探测；成功可用的名称写入 `user.yaml`，配置失败或仍不存在的资源不写入。`--skill-install project|shared|skip` 指定技能补装目标：`project` 装到项目 `.agents/skills`（默认），`shared` 装到公共 `~/.agents/skills`，`skip` 表示不补装。MCP 的服务名只按 Agent 配置文件判定，不连接服务或验证工具调用。

技能与 MCP 的来源统一记录在**资源清单**里，CLI 按名字查清单再决定去哪获取。默认读包内 `assets/catalog.yaml`，项目 `.spec/catalog.yaml` 覆盖，`LM_SPEC_CATALOG` 可指向其他文件。`lm-spec catalog` 列出全部映射，`lm-spec catalog <名>` 查看单个资源的来源与路径。

清单**只记录人人可访问的远程地址，不含任何本机路径**，这样同一份清单在别人机器上直接可用。本机若已有同一仓库的工作副本，用 `LM_SPEC_SKILL_SOURCE_DIR` 或 `--from` 指定，不写进清单。

清单分四部分。`sources` 登记远程仓库（`url`、可选 `ref`，以及可选 `sshUrl` 作为备用协议）。`skills` 按名字记 `source` 与 `path`，`path` 是技能目录相对来源根目录的位置。`bundledSkills` 收录没有远程仓库、随应用分发的技能，只记 `providedBy` 与说明，不记安装路径。`mcps` 记来源性质与配置指引。

`path` 这一层是必需的：技能库存在嵌套技能，`writing-plans` 实际在 `superpowers/writing-plans`，`find-skills` 在 `skill-routing/skills/find-skills`（三层）。仅按名字在「顶层 + 一层子目录」中查找会漏掉后者，清单给出精确路径后都能取到。技能名仍是扁平叶子名，安装目标目录也扁平，来源内的嵌套结构不带入项目。默认清单只收录 `TomorrowLM/lm-skill` 一个远程来源；`ego-browser` 随 ego lite 应用分发、没有远程仓库，列在 `bundledSkills` 中，缺失时提示装该应用而不是尝试下载。其他来源的技能由项目自行在 `.spec/catalog.yaml` 中补充，或用 `--from` 从本地副本安装。

MCP 条目记录来源性质与配置写法，`installable` 表示**能否由 CLI 代为写入宿主配置**：来源明确且不需要凭据才为 `true`（如 `npm` 类的 `gitnexus`）。`http` 记服务地址并说明是否需要凭据，`local-gateway` 由外部工具接入，`bundled` 随宿主分发，`unknown` 表示来源待核实，这几类为 `false`，只给人工指引。清单不保存凭据，也不固化随安装或版本漂移的本机网关地址与运行时路径。

默认清单只收录流程可能声明的服务（当前为 `gitnexus`、`yunxiao`、`figma`、`lm-swagger`），不抄录某台机器上恰好配了什么。由外部工具或宿主自身管理的服务（`local-gateway` / `bundled`，例如某个本机网关或宿主内置运行时）无法由 `lm-spec` 准备，需要时由项目写进 `.spec/catalog.yaml`；代码仍支持这两类并给出对应人工指引。

缺失 MCP 可由 `lm-spec mcp config <名> --agent <id> --scope project|shared` 写入配置：`--agent` 决定写哪个客户端，可用 id 由宿主清单登记（默认 `copilot`、`codex`、`dsh`、`cursor`，见 §4.2 与 `lm-spec agents`）；`--scope` 决定项目级还是用户级，默认 `copilot` + `project`。内置四个宿主的机制并不相同，下表是清单当前登记的内容：

| agent | project | shared | 写法 |
| --- | --- | --- | --- |
| `copilot` | `.vscode/mcp.json` | `%APPDATA%/Code/User/mcp.json` 或所选 profile 的 `profiles/<id>/mcp.json` | 顶层 `servers` 键下新增服务 |
| `codex` | 不支持 | `~/.codex/config.toml` | 追加 `[mcp_servers.<名>]` 段 |
| `dsh` | 不支持 | `~/.dsh/profiles/<profile>/cordis.patch.yml` | 追加 `insert` 的 `@deepseek-ai/dsh-mcp-client` 插件实例 |
| `cursor` | `.cursor/mcp.json` | `~/.cursor/mcp.json` | 顶层 `mcpServers` 键下新增服务 |

`codex` 与 `dsh` 在清单中没有 `project` 位置，`--scope project` 直接报错并提示改用 `shared` 或换宿主。DSH 的 MCP 是 profile 内的插件实例而非独立服务表，用 `--profile` 指定 profile（默认取清单的 `defaultProfile`，即 `headless`）；`stdio` 服务写 `transport: stdio` 加 `command`/`args`，`http` 服务写 `transport: streamable-http` 加 `url`，与 DSH MCP 客户端文档一致。探测按清单的 `probeGlob` 扫描各 profile 的 `cordis.patch.yml`，按 `config.serverName` 判定是否已配置。`cursor` 的位置按通用 `mcpServers` 约定登记，未在本机实测。

初始化需要配置 MCP 时，交互向导先让用户多选 Agent 工具（默认来自宿主清单），再为每个所选工具选择项目级或用户级位置；Copilot 选择用户级时自动展开到当前电脑的默认 profile 和所有已存在 profile，不询问、也不记录本机 profile ID。DSH 用户级配置仍询问 DSH profile。同一缺失 MCP 会按这些目标逐个生成预览并确认写入；没有选择 Agent 工具时跳过配置写入。通用只读探测覆盖宿主清单中的项目与用户级配置；`setup` 同步本机可用清单时按保存的 `resources.mcpTargets` 定点检查，Copilot 用户级按展开后的全部 profiles 检查。只有检测到服务名，并不代表已经连接或可以调用工具。需要凭据或来源待核实的 MCP 仍需按提示自行配置。

默认直接落盘，加 `--preview` 只预览目标文件与拟写入内容；已配置的服务不重复写入，原文件其余内容（含注释与格式）逐字保留，预览之后文件被改动则拒绝写入。需要凭据、由外部工具接入或来源待核实的服务只输出人工步骤，不生成配置。配置写好后重新 `init`，该声明即被保留。

`skill install` 的来源按顺序确定：给了 `--from` 就只读该本地目录（可指向单个技能目录或技能库根目录），全程不联网；未指定时先按清单 `path` 在 `LM_SPEC_SKILL_SOURCE_DIR` 指向的本地技能库中查找，再浅克隆清单登记的远程来源到系统临时目录取用，用完即删。克隆先试 `url`，不可达时回退 `sshUrl`（部分网络下 HTTPS 不通而 SSH 可用），两者都失败才报错并给出改用 `--from` 的提示。清单未收录该技能时，退回按名字在 `LM_SPEC_SKILL_SOURCE` 与默认来源 `TomorrowLM/lm-skill` 中查找；`bundledSkills` 中的技能直接说明由哪个应用提供，不尝试联网。安装只写目标技能目录，已存在的同名文件一律跳过，默认直接落盘，`--preview` 只预览目标绝对路径、命中来源与文件清单；`--to shared` 的目标在项目工作区之外，预览会明确提示。`lm-spec skill list` 列出两处目录下含 `SKILL.md` 的技能。

探测位置可用环境变量覆盖，便于多机与测试隔离：`LM_SPEC_SHARED_SKILLS` 指定公共技能目录，`LM_SPEC_MCP_CONFIG` 追加一个 MCP 配置文件，`LM_SPEC_AGENTS` 指定另一份宿主清单。

本机资源过滤只发生在 `.spec/.cache/flow/<name>.yaml`：源流程文件保留团队节点定义，`config.yaml` 的 `flowResources` 同步登记模板声明，不代表每台电脑都已安装。`user.yaml` 中的个人可用清单作为缓存过滤依据；资源缺失时 `doctor` 提示运行 `setup` 补齐本机资源。

初始化时，已有技能、模板与项目流程副本不覆盖、不追加修改；`config.yaml` 作为团队默认配置按本次选择重写（保留 `variables`）。新格式 `user.yaml` 保留个人覆盖，只更新 `resources.skills/mcps` 为本机探测可用集合。选择注入时，`AGENTS.md` 的用户内容保留，lm-spec 管理段按幂等规则维护；选择不注入时完全不改该文件。用户后续可主动同步流程资源声明到 `config.yaml` 的 `flowResources`，不因此改写流程文件。`doctor` 检查配置有效性、`features.mode`、页面源码根目录、团队与个人清单、流程声明的资源及两个适配器的能力声明，并在 `resources` 字段给出实际查过的位置；本机缺少资源报告 error 级 L06，提示运行 `setup`；`--fix` 未实现。

如果项目已有配置，初始化保留原内容，不静默改动默认流程或资源选择；用户的新选择与已有配置冲突时，报告未应用的内容。非交互场景应由调用方明确提供选择和确认，无法确定时暂停并提示，不把预选项当作已确认。

内置流程随 `lm-spec` 分发，提供通用开发 `standard` 和前端专项 `front-end` 两种模板。向导的流程候选**动态发现**：包内 `assets/flows/*.yaml` 与项目 `.spec/flows/*.yaml` 的并集（标题取 YAML `title`），支持多选，不写死模板名单；选中多个时再选默认流程。技能与 MCP 的推荐项由**所选流程的节点声明**汇总而来（回退改流程后重算），清单其余资源仅作为候选补充。交互终端直接运行 `lm-spec init`，按提示选择 Agent 工具、流程、功能说明模式与文档目录、`AGENTS.md` 是否注入、技能放置与技能、MCP 放置与 MCP；缺失资源可按提示补齐，最后预览并确认初始化。`init` 会把所选内置流程 YAML 复制到 `.spec/flows/`；同名项目流程保留。`AGENTS.md` 只提供注入与不注入两项；模板默认复制供项目定制，也可选择跳过。资源补齐各自确认并即时应用，取消最后的初始化确认不会撤销已经确认的安装或配置。额外选中的技能和 MCP 记录在项目选择中，不自动分配到流程节点；可编辑流程后执行 `sync`。非交互参数方式见 §8；内置模板升级差异提示仍待设计。

流程 YAML 的占位符直接引用**合并配置树**：整个 YAML 就是变量空间，`{output.root}`、`{output.features.dir}`、`{agents.default}` 等带点路径按层取值，无需预注册变量；用户改配置后自动跟随。`{project.*}` 读项目 `variables`，`{flow.*}` 读本流程 `variables`（其值先按配置树解析）。例如 front-end 的页面注册表默认 `pageRegistry: "{output.root}/{output.features.dir}/pages.yaml"`——`features.dir` 改成 `pages` 后自动指向 `docs/pages/pages.yaml`，不写死路径。dispatch 简报的 instructions 同样展开这些路径占位符。

向导采用「有序步骤 + 游标 + 答案缓存」的导航模型，支持撤回到任意已答步骤并改答案。真实终端（stdin 与 stdout 均为 TTY）下自绘单屏界面：顶部常驻「步骤 N/总数 · 标题」进度，屏上只画当前步、不再堆叠历史步骤；`←` 回上一步、`→` 或 Enter 确认前进、`↑↓` 选择、空格切换多选、Esc 取消整个向导。非 TTY（管道、CI、测试）下退回文本行输入，在任意提问处输入 `back` 回上一步、`goto N` 跳到第 N 步、`steps` 查看步骤进度，其余回答方式与文本模式一致。回退会把目标步及其之后的答案级联作废并重问，条件步骤（如仅在「两种流程都要」时出现的默认流程）依当前答案重新判定是否激活。一旦执行到写盘步骤（安装技能、写入 MCP 配置），即置为提交点，此后禁止回退到该步之前并给出提示，已写入的不会自动回滚；最后的初始化预览与确认仍在提交点之后。导航引擎（游标、级联失效、提交闸门、进度渲染）与终端 IO 解耦，按键解析和帧渲染为纯函数，均可脱离终端单测。

用户需要新增或修改节点依赖时，直接编辑项目中可定制的流程 YAML；不提供新增依赖或新增场景模板的命令。之后用户主动执行同步命令，CLI 读取项目实际生效的流程文件（包括项目同名覆盖），提取节点声明的技能和 MCP，预览对 `config.yaml` 的 `flowResources` 的变更，经确认后更新记录。

同步命令默认扫描项目当前启用的所有流程；指定 `--flow` 时只同步对应的已启用流程，其余流程的记录保持不变。指定未启用流程时提示并停止，不更新记录。同步先读取并校验本次范围内所有文件，再预览差异；确认后一次更新扫描范围对应的声明，保留初始化选择等无关信息。流程文件解析失败或用户取消时，保留原记录。

团队节点资源支持双向同步：`lm-spec update template` 从流程写入 `config.yaml`，`lm-spec update config` 从团队配置写入项目流程副本。两者只同步节点资源、MCP 元数据及资源专属指令，不改通用任务说明或个人 `user.yaml`。`.spec/sync-baseline.json` 保存上次同步的双方节点状态，应随项目配置提交；同一节点双方都发生冲突性变更，或初次没有基线且两边不一致时，命令停止并提示人工核对。同步后重建缓存；资源是否可用由 `doctor` 检查。

### 4.2 执行宿主清单（`agents.yaml`）

每个执行宿主把 MCP 配在哪个文件、用什么格式承载服务，都记录在独立的宿主清单里。`mcp config` 按这份清单决定写哪个文件，`init` / `doctor` 的探测按同一份清单决定读哪些文件，两处共用同一事实，代码里不写死任何宿主分支。

默认读包内 `assets/agents.yaml`，项目 `.spec/agents.yaml` 整份覆盖，`LM_SPEC_AGENTS` 可指向其他文件（优先级最高）。`lm-spec agents` 列出全部宿主与通用项目级位置，`lm-spec agents <id>` 查看单个宿主的格式与路径模板。覆盖是替换而非合并：项目清单里没有的宿主不再可用。

清单只写相对锚点的路径，不写任何具体机器的绝对路径，这样同一份清单在别人机器上直接可用：

| 锚点 | 展开为 |
| --- | --- |
| `{root}` | 项目工作区 |
| `{home}` | 用户主目录 |
| `{appData}` | 漫游应用数据目录（Windows 的 `%APPDATA%`） |
| `{profile}` | DSH 这类按 profile 分目录的宿主的 profile 名 |

每个宿主条目的字段：

| 字段 | 含义 |
| --- | --- |
| `display` | 展示名称，用于提示与报错 |
| `format` | `json`、`toml` 或 `dsh-patch`，决定写入与解析方式 |
| `container` | `json` 格式承载服务的顶层键（`servers` 或 `mcpServers`），`json` 必填 |
| `project` | 项目级配置路径模板；缺省表示该宿主没有项目级位置 |
| `shared` | 用户级配置路径模板 |
| `tomlSection` | `toml` 的段前缀，`toml` 必填 |
| `defaultProfile` / `plugin` | DSH 的默认 profile 与 MCP 客户端插件名，`dsh-patch` 必须有 `plugin` |
| `probeGlob` | 探测时扫描的位置模板，可含一层 `*`；缺省时用 `shared`，位置含 `{profile}` 时必填 |
| `note` | 生效方式等说明，例如是否需要重载窗口 |

`project` 与 `shared` 至少声明一个。`projectFallbacks` 记录与宿主无关的通用项目级位置（`{root}/.mcp.json`），任何宿主都可能读取，探测时一并纳入。

加载时校验 `version`、格式与容器白名单、必填字段，并要求路径必须使用已知锚点、不含 `..`；不合规直接报错并指出是哪个宿主的哪个字段，避免把配置写到预期之外的位置。位置用了 `{profile}` 却没给 `probeGlob` 也会被拒绝：否则探测会把 `{profile}` 展开成空串，静默查一个不存在的位置并判定服务缺失。

### 4.3 建议目录结构

```text
业务项目/
├── AGENTS.md
├── .agents/skills/
│   └── <技能>/SKILL.md              # 项目已有的技能，或 skill install --to project 补装的技能
├── .spec/
│   ├── config.yaml                  # 团队公共配置（流程、路径、默认模式、宿主），进 Git
│   ├── user.yaml                    # 本机可用资源 + 个人覆盖，不进 Git
│   ├── .cache/                      # CLI 生成的合并缓存：config.yaml + flow/<name>.yaml，不手工编辑
│   ├── agents.yaml                  # 可选：整份覆盖内置宿主清单（见 §4.2）
│   ├── catalog.yaml                 # 可选：整份覆盖内置资源清单（见 §4.1）
│   ├── runtime.lock                 # 运行进程持有时写入，记录 pid、token 与 reclaimed
│   ├── feature-preview.json         # feature preview 与 apply 之间的待确认状态
│   ├── flows/                       # 项目定制的同名流程；init 剔除缺失资源时也写在这里
│   └── templates/                   # 项目定制的同名文档模板（init 默认复制六个）
└── docs/                            # 文档根目录及模块模式示例，可配置
    ├── features/
    │   ├── README.md
    │   └── <模块>/
    │       ├── README.md
    │       └── <功能>.md
    └── design/
        └── <日期>-<需求>-design/
            ├── index.md
            ├── tasks.json
            ├── tasks/               # 创建任务时生成的任务说明
            ├── results/
            ├── reworks/
            ├── assets/
            └── evidence/
```

### 4.4 两类文档的区别

| 位置 | 回答的问题 | 更新时机 |
| --- | --- | --- |
| 功能说明目录（默认示例 `docs/features/`） | 系统现在有哪些功能、行为、规则和限制 | 需求验收后，经确认同步 |
| 需求文档目录（默认示例 `docs/design/`） | 这次需求为什么做、怎么设计、怎么执行、怎么验收 | 需求进行中持续写入 |

需求目录内部遵循**单一事实源**：范围、总体方案和验收标准放在 `index.md`；任务要求放在 `tasks/`，调度和状态保存在 `tasks.json`；原始证据在 `evidence/`；`results/<taskId>.md` 写结论与指针。功能说明正文经 `feature preview --content` 直传，不落中间素材文件；必须走 `--file` 时用完即删。

功能说明的组织模式在初始化时由用户选择，路径都相对于配置的功能说明根目录：

| 模式 | 组织方式 | 适用示例 |
| --- | --- | --- |
| `page` | 按页面源码的相对目录组织页面说明；页面源码根目录由项目配置 | 页面应用中的 `orders/detail/index` 对应 `orders/detail/index.md` |
| `module` | 按业务或能力模块，再按功能组织；模块可有 `README.md` 索引 | 后端订单导出、插件预览搜索、桌面工具音量监测 |

初始化时可调研项目的页面目录、路由及现有文档，或业务模块、插件和工具的组织方式，向用户展示推荐模式及依据。例如页面和路由是主要组织单位时可推荐 `page`；后端、插件、桌面工具等按业务或能力组织时可推荐 `module`。混合项目或现有目录无法支持明确判断时，展示两种方式供用户选择；目录存在与否只作为线索，不作为自动定论。最终选择由用户确认并写入 `.spec/config.yaml` 的团队默认，个人可在 `user.yaml` 覆盖；未确认时不以预选项或猜测代替。

页面模式参考 `writing-doc` 的页面路径镜像规则；页面源码目录不是路由，路由与页面的关系应结合实际项目确认。页面注册表与功能说明是不同资料：注册表位置与条目格式由 `output.features.registry` 配置（file 相对 featuresDir，entry 为骨架），front-end 流程通过 `{flow.pageRegistry}` 引用解析后的完整路径，随用户配置动态跟随，不写死 `docs/pages`。模块模式按能力边界判断归属，不按源码文件数量机械拆分。

用户确认项目模式后，根据现有索引、页面或模块职责建议目标文件，归属不明确时展示候选并确认；一次需求可以影响多个说明。更新现有文件前仍展示差异并经用户确认。模式切换不自动迁移或覆盖旧文档，迁移方式待另行设计。

## 5. 配置模型

### 5.1 配置分层与覆盖优先级

配置分两层，同名键由个人层覆盖公共层（对象递归合并，数组与标量整体替换，个人层显式 `null` 删除该键）：

```text
内置默认（工具自带）
  → 项目 .spec/config.yaml（团队公共：流程、路径、命名、默认 features.mode、执行宿主）  进 Git
    → 项目 .spec/user.yaml（个人覆盖：本机相关与写入位置，可覆盖任意同名键）  不进 Git
      → 项目 flows/<name>.yaml（同名覆盖内置流程）
        → 项目 .spec/templates/<templateId>.md（同 ID 覆盖内置模板；templateId 可含 flow/name）
```

`config.yaml` 是团队共享基线，被视为 init 生成的默认配置：重跑 `lm-spec init` 会按本次选择直接重写它（`variables` 原样保留，避免流程里的 `{project.x}` 失效），再由团队编辑并提交。`user.yaml` 是本机状态与个人定制层：新分层格式保留个人覆盖，只由 init/setup 更新 `resources.skills/mcps`；旧版 `initialization` 与 `flowResources` 迁移时移除，其他个人偏好保留；无法解析时保留原文件不动。init 同时把 `.spec/user.yaml` 追加到项目 `.gitignore`（已有则不重复）。个人可在 `user.yaml` 写任意同名键覆盖公共值，例如 `features: { mode: module }` 只改自己的功能说明组织方式，或 `flows: { default: front-end }` 改个人默认流程；未写的键沿用团队配置。

团队配置与本机状态分层保存：`config.yaml` 的 `resources.skills/mcps` 是项目推荐清单，`resources.skillInstall`（技能补装位置）与 `resources.mcpTargets`（MCP 写入宿主目标）是团队默认——都随 Git 分发，换机器 clone 后 `setup` 按这些声明准备本机环境。`flowResources` 由 `init` 生成、`sync` 维护，记录节点需求而非本机状态。`.spec/user.yaml` 的 `resources.skills/mcps` 是当前电脑实际可用的资源清单，由 init/setup 探测后写入；缓存只保留这份清单中的节点依赖。`resources.skillInstall`、`resources.mcpTargets`、`resources.mcpMode` 仅在个人确实需要覆盖团队写入偏好时写入 user.yaml，`lm-spec config user` 负责更新。Copilot 用户级 MCP 目标不保存 profile ID，运行时写入当前电脑所有 VS Code profiles。读取优先级统一为：显式命令行参数 > user.yaml 个人层 > config.yaml 团队默认 > 出厂默认。团队同步只修改对应节点资源、专属指令与同步基线，不触碰个人层，不保存姓名等个人身份信息或 MCP 密钥。实际结构如下：

```yaml
# .spec/config.yaml（团队公共，进 Git）
version: 2
flows: { enabled: [standard, front-end], default: standard }
features: { mode: page }        # 团队默认，个人可在 user.yaml 覆盖
resources:
  skills: [brainstorming, api-contract]   # 团队推荐给项目使用的资源
  mcps: [lm-swagger]
  skillInstall: shared                    # init 确认的技能补装位置，团队默认随 Git 分发
  mcpTargets:                             # init 确认的 MCP 写入目标，换机器仍生效
    - { agent: codex, scope: shared }
flowResources:
  front-end:
    nodes:
      p2-document:
        skills: [api-contract]
        mcp: [lm-swagger]
output: { ... }

# .spec/user.yaml（个人配置与本机状态，不进 Git）
version: 2
resources:
  skills: [brainstorming]          # 本机确实存在的技能
  mcps: [lm-swagger]               # Agent 配置中存在服务名的 MCP
# 个人偏好可选覆盖团队的资源安装位置和 MCP 目标：
#   skillInstall: shared
#   mcpMode: local
#   mcpTargets: [{ agent: codex, scope: shared }]
# 个人还可加任意覆盖，例如：
# features: { mode: module }
```

旧单层格式（`config.yaml` 无 `version: 2` 或 `user.yaml` 含 `initialization`）仍可读：`loadProject` 自动识别并把 `user.initialization`/`features`/`flowResources` 映射为生效视图，`doctor` 给出 warn 提示运行 `lm-spec init` 迁移。重跑 `lm-spec init` 即完成迁移：`config.yaml` 重写为 version 2 分层格式并承载本次推荐资源集，旧 `user.yaml` 重置为新版个人配置并记录本机已探测可用资源。

### 5.1.1 合并缓存 `.spec/.cache`

Agent 不自己合并两层配置，也不按原始流程推断可用资源；CLI 负责生成合并结果缓存：

- `.spec/.cache/config.yaml`：`config.yaml` 被 `user.yaml` 覆盖后的完整生效配置。
- `.spec/.cache/flow/<name>.yaml`：每个启用流程的执行模板，按合并配置中的 `resources.skills/mcps` 过滤节点 `prerequisites`。setup 将本机实际可用清单写进 user 层，因此本机缺失的技能或 MCP 不会进入该电脑的执行模板；团队源流程与 `config.yaml` 声明不变。停用流程的缓存文件会被清理。

缓存生成时会将 `outputs[].file` 中的配置引用展开为当前项目的有效路径。例如源模板写 `{output.root}/{output.design.dir}/{output.design.folder}/{output.design.entry}`，配置为 `docs`、`design`、`{date}-{slug}-design` 和 `index.md`，缓存流程会得到 `docs/design/{date}-{slug}-design/index.md`。只有日期、需求标识、任务编号等运行期值会保留到需求或任务创建后展开；输出声明不使用 `{designDir}` 这类 CLI 运行期别名。

缓存在 `init`、`config`、`config user` 成功后重建；缓存缺失时运行 `lm-spec config` 即可补建。缓存由 CLI 覆盖生成，不手工编辑、不进 Git；lm-spec 技能指导 Agent 优先读这两个缓存文件。

例如：项目启用 `standard` 或 `front-end` 时，分别使用 [standard.yaml](./assets/flows/standard.yaml) 或 [front-end.yaml](./assets/flows/front-end.yaml) 作为内置模板；如果项目存在同名 `.spec/flows/*.yaml`，则选用项目版本。`init`、`sync` 与配置解析已实现：优先读项目 `.spec/flows/`，缺失时回退包内同名模板。

### 5.2 `config.yaml`

项目级配置负责「输出到哪里、叫什么名字、用什么执行」，不负责描述流程步骤。以下为团队公共层，个人可在 `.spec/user.yaml` 用同名键覆盖。

```yaml
version: 2
flows:
  enabled: [standard]
  default: standard # 必须包含在 enabled 中；也可以改为启用 front-end
features:
  mode: module # 团队默认功能说明模式，个人可在 user.yaml 覆盖

output:
  root: docs # 项目生成文档的统一根目录，可由用户配置
  features:
    dir: features # 相对于 output.root
    overview: README.md
    pageSourceRoot: src/pages # page 模式示例，按项目实际目录配置
    page: "{pagePath}/index.md" # page 模式
    module: "{module}/README.md"
    feature: "{module}/{feature}.md" # module 模式
    document: "{pagePath}/index.md" # 缓存由 CLI 按 features.mode 从 page/module 派生，允许项目覆盖
    registry: # 页面注册表：路由与设计文档索引（front-end 流程使用）
      file: pages.yaml # 相对 featuresDir
      entry: # 条目骨架即格式约定，key 为页面标识（如 login、town-home）
        title: "{pageTitle}"
        path: "{routePath}"
        description: "{description}" # 可选
        design: # 关联需求目录，可多条；无则省略
          - title: "{designTitle}"
            path: "{designDir}"
        # children: 子页面，与 entry 同结构递归；无则省略
  design:
    dir: design # 相对于 output.root
    folder: "{date}-{slug}-design"
    entry: index.md
    tasksDir: tasks
    ledger: tasks.json
    results: "results/{taskId}.md"
    reworks: "reworks/{taskId}/iteration-{attempt}.md"
    evidence: "evidence/{nodeId}.md"
  archive:
    enabled: false
    dir: "{designsDir}/archive/{date}-{slug}"

templates:
  dir: .spec/templates

agents:
  default: copilot
  copilot:
    command: code
  dsh:
    mode: headless
    profile: headless
    # permissionMode: workspace-write   # 可选；经 DSH_PERMISSION_MODE 传给 headless 沙箱，未写沿用 DSH 默认
```

派发执行者的选择优先级：`--agent` 显式指定 > **当前宿主**（detectHost 判定在 DSH 内则用 DSH 适配器、在 VS Code/Copilot 环境则用 Copilot 适配器）> 任务登记的 executor（节点声明 → 流程 defaults → `agents.default`）。宿主判定依据环境变量（DSH_SHELL/DSH_AGENT、VSCODE_IPC_HOOK_CLI 等），Codex 等其他环境无宿主线索时回落任务登记值。适配器参数从 `agents` 段读取：dsh 的 `profile` 与 `permissionMode`（映射 DSH_PERMISSION_MODE，可设 danger-full-access 跳过 ACL 沙箱）、copilot 的 `command`；dispatch 与 rework 续接共用同一份参数。
`output.root` 是生成项目文档的统一根目录，由用户在初始化时确定；示例为项目内的 `docs`。`features.dir` 和 `design.dir` 相对于该根目录，分别得到 `docs/features` 和 `docs/design`。需求过程中的方案、任务结果、返工和验收证据继续相对于各需求目录解析。项目级 `AGENTS.md` 和 `.spec/` 配置遵循各自的位置约定。所有路径都经工作区内校验（含符号链接逃逸检查），越界即报错；`output.design.folder` 必须是单个目录名。旧键 `output.changes` 已更名 `output.design`：读取时就地迁移，旧配置无需手工改。

生效配置的 `features.mode`（config 默认被 user 覆盖后的值）决定功能说明的归属方式，不自动决定使用哪种研发流程。选择 `page` 时由用户在项目配置中指定页面源码根目录并依据项目实际页面路径定位；选择 `module` 时按确认后的模块和功能名称定位。用户确认的模式缺失或无法读取时应提示确认，不得猜测。两个取值已实现；非标准项目需按实际目录覆盖 `output.features` 的命名模板。

支持在项目配置和流程文件中定义公共变量，`{project.x}` 与 `{flow.x}` 的解析已实现（加载流程时替换，未定义变量直接报错，不支持嵌套引用）：

```yaml
# .spec/config.yaml：供项目中多个流程使用
variables:
  projectLabel: example-project
```

```yaml
# .spec/flows/standard.yaml：仅当前流程使用
variables:
  planName: implementation-plan.md

nodes:
  - id: design
    type: agent
    instructions: "为 {project.projectLabel} 编写方案。"
    outputs:
      - file: "{output.root}/{output.design.dir}/{output.design.folder}/{flow.planName}"
```

`{project.projectLabel}` 显式引用项目变量，`{flow.planName}` 显式引用当前流程变量；同名变量按前缀区分，不互相覆盖。`{docsRoot}` 引用统一文档根目录。项目及流程变量用于路径等单个值的引用；首版不设计通过公共变量复用技能或 MCP 列表。所引用的变量未定义时应提示名称并停止相关解析，不生成或同步错误结果。变量中不保存 MCP 密钥或令牌。

YAML 自带锚点和别名，可复用同一 YAML 文件内的内容；这里的跨配置变量替换由 `lm-spec` 实现，并非 YAML 自带功能。支持的数据类型、嵌套引用和循环依赖的处理仍待详细设计。

流程模板里的文件地址统一放在 `outputs[].file`，路径由 `output` 配置字段组成，例如 `{output.root}/{output.design.dir}/{output.design.folder}/{output.design.entry}`。生成 `.spec/.cache/flow` 时，CLI 会把这些字段展开为当前项目的有效路径；`{date}`、`{slug}`、`{taskId}`、`{nodeId}` 等只有需求或任务确定后才能得出的值会保留到执行时展开。输出声明不得使用 `{designDir}`、`{featuresDir}` 等 CLI 运行期别名。`output.features.document` 默认由 `features.mode` 从 `output.features.page` 或 `output.features.module` 推导，项目可显式覆盖。

运行期变量包括：`{date}`、`{slug}`、`{module}`、`{feature}`、`{pagePath}`、`{taskId}`、`{nodeId}`、`{attempt}`。指令文本可使用 `{designDir}`、`{entryFile}`、`{tasksDir}`、`{nodeEvidence}` 等 CLI 运行期变量；它们由当前需求上下文生成，不用于 `outputs[].file`。输出文件名、目录和根路径均从 `output` 配置字段取得。未定义的运行期占位符会报错，不静默保留字面量。

需要贴近 OpenSpec 布局时，可将 `output.root` 设为 `openspec`、`changes.dir` 设为 `changes`、`folder` 设为 `{slug}` 并启用 `archive`；功能说明也会相对于同一根目录组织。

### 5.3 流程 YAML

流程文件负责「有哪些节点、依赖什么、需要什么能力、产出到哪里」。

缓存中的节点字段顺序包含 `id`、`name`、`type`、`dependsOn`、`taskSplit`、`taskTarget`、`taskExecution`，以及节点控制字段、`inputs`、`prerequisites`、`resourceInstructions`、`instructions`、`prompt`、`outputs`。未使用字段省略；扩展字段排在已知字段后并按名称排序。`taskSplit: true` 表示 agent 阶段可登记编码 task；可用 `taskTarget` 指定任务归属的执行节点。`taskExecution: true` 表示节点状态由所属 task 推导；`executionModeRequired: true` 要求登记任务时显式指定执行方式。

```yaml
version: 1
name: standard

classify:
  # 命中任一关键词即走完整路径；字符串按名称匹配，映射项可给多语言关键词。
  full:
    - { name: api, keywords: [接口, API, 契约] }
    - { name: permission, keywords: [权限, 鉴权, 角色] }
  default: full
  lightweight:
    # 轻量路径下这些确认点合并为一次评审，均须是 approval 节点。
    mergeApprovals: [discovery-approval, plan-approval]

nodes:
  - id: discovery
    name: 需求调研
    type: agent
    prerequisites:
      skills: [brainstorming]
      mcp:
        - server: yunxiao
          tools: [get_work_item]
          required: false
      tools: [read, search]
    outputs:
      - template: standard/requirements
        file: "{output.root}/{output.design.dir}/{output.design.folder}/{output.design.entry}"

  - id: design
    name: 技术方案
    type: agent
    dependsOn: [discovery]
    prerequisites:
      skills: [writing-doc, api-contract]
      mcp:
        - server: swagger
          tools: [get_swagger]
          required: true
    instructions: |
      凡能从源码或既有文档确认的事实，不反问用户。
    outputs:
      - template: standard/design
        file: "{output.root}/{output.design.dir}/{output.design.folder}/{seq}-design.md"

  - id: design-approval
    name: 方案确认
    type: approval
    dependsOn: [design]

  - id: implementation
    name: 编码实现
    type: agent
    dependsOn: [design-approval]
    maxAttempts: 3
    onFail: rework # 记录失败并交主 Agent 判断；阻塞不自动返工

  - id: verification
    name: 测试验收
    type: check
    dependsOn: [implementation]

  - id: feature-sync
    name: 功能说明同步
    type: doc
    dependsOn: [verification]
```

`type` 是唯一决定「由谁执行」的字段，其余字段按类型各取所需：

| type | 独有字段 | 中控等待什么 | 结果判定 |
| --- | --- | --- | --- |
| `agent` | `taskSplit`、`taskTarget`、`taskExecution`、`executor`、`prerequisites`、`instructions`、`outputs`、`batches`、`forbidParallel`、`mergeChecks`、`sources`、`maxAttempts`、`onFail` | 普通阶段与任务规划阶段用 `node complete`；`taskExecution: true` 节点由 task 状态推进 | 普通阶段声明的 outputs 均存在且非空才 `completed`；无 outputs 的阶段可直接完成；执行节点按 task 状态聚合 |
| `approval` | `prompt`、`onReject` | `confirm` 或 `reject` | 人工决定，无自动通过路径 |
| `check` | `commands`、`outputs` | 执行声明的命令并写入 outputs，再用 `node complete` | 声明的 outputs 均存在且非空；CLI 不代为执行 `commands`，也不读取退出码 |
| `doc` | `outputs`、`source`、`confirmRequired` | `feature preview` 后由你确认 `feature apply` | 确认后才写入功能说明；未确认不写入，实际写入路径记入账本 |

`agent` 不自动等于编码任务。只有流程节点显式声明 `taskSplit: true` 才允许 `task add`；配置 `taskTarget` 后，任务写入指定执行节点，拆分计划节点本身仍可用 `node complete` 完成。`taskExecution: true` 的 agent 节点根据所属 task 状态推进。未配置 `taskTarget` 的旧流程继续把 taskSplit 节点自身作为任务执行节点。调研、方案、验收、审查等普通 agent 阶段直接执行并用 `node complete` 登记；节点可不声明 outputs。`check` 节点也不创建 task：执行者运行 `commands`、填写 `outputs` 后调用 `node complete`。CLI 校验所有已声明的输出文件存在且非空，但不代为执行命令，也不读取退出码。

四类节点按用途选择推进路径：声明 `taskSplit: true` 的 agent 阶段可登记 task；task 归属 `taskTarget` 或旧式 taskSplit 自身；`taskExecution: true` 节点走 task 生命周期。普通 `agent` 与 `check` 阶段走 `node complete`；`approval` 走 `confirm` / `reject`；`doc` 走 `feature preview` / `apply`。未声明 `taskSplit: true` 的节点调用 `task add` 会被拒绝。

通用字段：

| 字段 | 作用 |
| --- | --- |
| `version` / `name` / `title` | 流程格式版本、标识与显示名 |
| `defaults` | 节点公共默认值，首版生效的是 `executor` 与 `maxAttempts`（节点内可覆盖）；`onFail` 可声明但未生效，失败与阻塞一律由主 Agent 判断 |
| `classify` | 决定走完整还是轻量路径，以及轻量路径允许合并哪些确认点 |
| `nodes[].id` | 节点唯一标识，`dependsOn` 与状态查询都以此为准 |
| `dependsOn` | 前置节点 ID 列表；构成流程拓扑，也是门控的实现方式 |
| `taskSplit` | agent 任务规划节点标记；设为 `true` 后允许按已确认计划创建编码 task |
| `taskTarget` | 可选的执行节点 ID；任务登记后归属此节点，目标须为 `taskExecution: true` 的 agent 节点 |
| `taskExecution` | 标记编码任务执行节点；该节点状态由所属 task 的执行与审查状态推导 |
| `executionModeRequired` | 要求 `task add` 必须提供 `--mode inline|subagent`；CLI 将人工选择写入账本 |
| `outputs` | 该节点的文件产物列表，每项用 `file` 声明文件地址；需要套用文档骨架时可声明 `template`。地址按 `output` 配置变量解析 |

公共流程草案使用 `inputs` 按上游节点引用产物：`node` 指向来源节点，`artifact` 标识 `outputs` 或任务 `results`。首版 `dispatch` 会按 `inputs` 列出上游节点与产物类型写入简报，并要求「必须先读取」；产物路径的自动核对按节点 `outputs[].file` 在 `submit` 时执行，`inputs` 的逐文件存在性校验待后续补齐。任务 `results` 路径按项目 `output.design.results` 和账本记录解析，不在流程中写死任务 ID。

结构化字段的作用是让 `check` 能真正校验，而不只靠 `instructions` 提醒 Agent 自觉。首版各字段的实际生效程度如下：

| 字段 | 首版实现 |
| --- | --- |
| `sources` | 已实现（`L12`）：按 `required: true` 项的 `record` 字段名在结果文件中逐项检索，缺项即报告 |
| `batches` | 部分实现（`L11`）：同节点出现多个 `running` 任务时提示人工核对批次，不自动阻止派发 |
| `mergeChecks` | 部分实现（`L13`）：声明后提示核对批次结束记录，不自动校验 |
| `onReject` | 部分实现：`reject` 输出回退目标提示，不自动改写上游节点状态 |
| `maxAttempts` | 已实现：达到上限后任务转 `blocked`，由主 Agent 或用户决定后续 |
| 按计划登记实现任务 | 自动拆分未实现：需由主 Agent 按计划逐条 `task add` |
| `forbidParallel` | 未实现：声明保留在 YAML 中，派发前不做资源冲突检查 |
| `onFail` | 未实现：失败与阻塞一律交主 Agent 判断，不触发自动返工 |
| `confirmRequired` / `source` | 未实现自动校验：`doc` 节点的落库仍由 `feature preview` / `apply` 的确认把关；实际写入文件记入账本 |

未实现的字段仍可写在 YAML 中作为团队约定，但 CLI 不会据此阻断，不能视为已生效的门禁。

### 5.3.1 内置流程示例

两个内置模板已被 CLI 实际加载与派发，`standard` 的完整生命周期与 `front-end` 的节点、技能与 MCP 解析均有自动化测试覆盖：

| 模板 | 适用范围 | 特点 |
| --- | --- | --- |
| [standard.yaml](./assets/flows/standard.yaml) | 通用软件开发，如后端、插件和桌面工具 | 调研、方案、确认、实现、验证审查和交付；不绑定特定技术栈 |
| [front-end.yaml](./assets/flows/front-end.yaml) | 完整页面或功能模块开发 | 参考页面开发工作流，包含页面专项的资源和验收要求 |

通用模板不预设执行宿主、技能、MCP 或项目验证命令；初始化时根据用户选择生成项目使用的流程。两个模板都可以单独启用，配置示例不代表初始化时自动选择。轻量确认合并（`classify.lightweight.mergeApprovals`）与返工回流（`maxAttempts`、迭代记录、返工文档）已实现并有测试；自动任务拆分尚未实现，需由主 Agent 按计划逐条 `task add`。

通用流程通过 `outputs[].file` 声明需求文档、实施计划、任务结果与验收证据，并使用 `inputs` 将这些产物与确认、执行及后续节点关联；功能说明文件由 `feature apply` 根据当前页面或模块配置确定，实际写入地址记入账本。轻量路径的确认合并已实现（组内确认点一起进入待确认，`confirm` 可一次传多个）；产物裁剪规则仍待设计。

页面流程按六阶段展开，包含 13 个节点、4 个 approval 确认闸门：

| 阶段 | 节点 | 类型 |
| --- | --- | --- |
| Phase 1 | `p1-discovery` → `p1-approval` | `agent` → `approval` |
| Phase 2 | `p2-summary` → `p2-approval` → `p2-document` | `agent` → `approval` → `agent` |
| Phase 3 | `p3-split` | `agent` |
| Phase 4 | `p4-implement` → `p4-merge-check` | `agent`（计划选择、任务登记与编码）→ `check` |
| Phase 5 | `p5-verify` + `p5-review` → `p5-approval` | `subagent`（`parallelGroup: p5-checks`）→ `approval` |
| Phase 6 | `p6-feature-sync` → `p6-delivery` | `doc` → `approval` |

原工作流的 HARD-GATE 在 YAML 中的落点：

| 规则 | 实现方式 |
| --- | --- |
| Phase 4 前禁止写业务代码 | `p4-implement` 依赖 `p3-split`；该节点先取得人工拆分方案与执行方式选择，再登记 task |
| 关键阶段产出需人工确认 | Phase1、Phase2、Phase5 与交付阶段使用 `approval` 节点；Phase3 计划由 Phase4 在登记任务前确认 |
| 验收确认被拒绝 | `p5-approval.onReject: p4-implement`；检查或审查失败的返工另见 §7.2 |
| 依赖任务须前置 `reviewed` | §7.2 全局约束，节点无需重复声明 |
| 小改动允许合并需求与技术要点确认 | `classify.lightweight.mergeApprovals` 配置 Phase1、Phase2 确认节点 |
| 统一 `tasks.json` 账本 | `config.yaml` 的 `output.design.ledger` |

项目可直接选用该内置流程，也可在 `.spec/flows/` 下同名覆盖。换技术栈时保持 `type` 与阶段结构，只调整 `commands`、`prerequisites` 和 `sources`；例如 VS Code 插件项目把 `p4-merge-check` 的命令换成 `npm run build` 加启动冒烟，并删除浏览器验收相关技能声明。

### 5.4 MCP 前置机制

MCP 的「声明」与「获取」分离：

```text
流程 YAML 声明需要的 MCP 与工具
  → init / setup / doctor 读 Agent 配置核对服务名是否存在
    → setup 按团队清单补配置，探测结果写入 user.yaml
      → 本机可用清单过滤生成执行缓存
        → CLI 把可用要求写进任务简报
          → Agent 通过当前宿主发现并调用工具
            → Agent 回传实际来源与结果
```

规则：

1. CLI 不下载也不启动 MCP 服务本体，服务由宿主按配置自行拉起。存在性判定只读配置文件里的服务名（位置见 §4.2），不连接服务，因此「配置里有」不等于「当前可连通」。
2. `setup` 按 `config.yaml` 的团队推荐 MCP 清单补齐缺少的 Agent 配置；是否存在只看 Agent 配置中有没有同名服务。成功确认的名称写到 `.spec/user.yaml` 的 `resources.mcps`，缓存依此过滤节点依赖。团队配置和源流程文件不会因某台电脑缺少服务而改写。`doctor` 对 user 清单或流程声明缺失报 error 级 L06，并提示运行 `setup`。
3. `required: true` 的能力在执行时缺失，节点转 `blocked` 并说明缺什么，不猜测资料内容。
4. `required: false` 的能力缺失时按配置降级，并在结果中如实记录未使用原因。
5. 宿主不支持事前检查时，由 Agent 执行时检查并回传；结果文档需记录接口或资料的真实来源，不得把降级来源标记为主来源。

### 5.5 文档模板

模板回答「这类文档长什么样」，流程 YAML 回答「这次要产出哪几份」。两者分离，项目只改模板就能调整全部同类文档的结构。

内置模板随 `lm-spec` 分发在包内 `assets/templates/<流程>/`，所有内置模板都使用流程命名空间：

| 模板 | 用途 | 使用位置 |
| --- | --- | --- |
| `standard/requirements` | 通用流程的需求与现状调研 | `standard.yaml` 的 `outputs[].template` |
| `standard/design` / `standard/plan` | 通用技术方案 / 实施计划骨架 | `lm-spec template standard/design` / `standard/plan` |
| `standard/design-plan` | 通用流程合并的方案与计划文档 | `standard.yaml` 的方案节点输出 |
| `standard/task-result` | 通用编码 task 的实现与验证结果 | `standard.yaml` 的实现 task 输出 |
| `standard/feature` | 通用流程的功能说明 | `standard.yaml` 的功能说明输出 |
| `standard/rework` | 通用流程的返工要求 | `review --rework` 按当前流程生成 |
| `standard/delivery` | 通用流程的交付摘要 | `standard.yaml` 的收尾输出 |
| `standard/evidence` | 通用流程的节点验收证据 | `standard.yaml` 的 `outputs[].template` |
| `front-end/feature-design` | 前端需求与重点技术实现方案骨架 | `front-end.yaml` 的 p2 与 p3 文档输出 |
| `front-end/task-result` | 前端编码 task 的实现与验证结果 | `front-end.yaml` 的 p4 编码 task 输出 |
| `front-end/evidence` | 前端流程的节点验收证据 | `front-end.yaml` 的 `outputs[].template` |
| `front-end/feature` | 前端流程的功能说明 | `front-end.yaml` 的功能说明输出 |
| `front-end/rework` | 前端流程的返工要求 | `review --rework` 按当前流程生成 |

流程模板彼此独立；相同用途的模板（如两个流程的 `evidence`、`feature` 和 `rework`）是不同文件，可以各自演进。前端流程每个已声明的 `outputs[]` 都指定模板 ID；p1 调研节点不声明 outputs，因此不生成文档。项目模板默认从 `.spec/templates/<流程>/<模板名>.md` 按完整 ID 查找，`config.yaml` 的 `templates.dir` 可整体改写该根目录；项目同 ID 文件优先于包内模板，不会回退到其他流程。

`outputs[].template` 写的是完整模板 ID，不会按当前流程名称猜测模板。模板 ID 对应 `assets/templates/<flow>/<name>.md`，项目覆盖文件对应 `templates.dir/<flow>/<name>.md`（默认 `.spec/templates/<flow>/<name>.md`）。解析只匹配完整 ID：先项目同 ID 文件，再包内同 ID 文件；不会回退到全局或另一个流程的模板。两处都没有时，简报标明模板缺失并保留节点说明的执行方式。

`lm-spec template` 列出内置模板和项目模板目录中的自定义模板；可用 `lm-spec template front-end/feature-design` 查看前端功能文档骨架。`init --templates copy` 只复制本次选中流程引用的模板（包括该流程的返工模板）；已存在文件不会覆盖。选择 `--templates skip` 时不复制，仍可使用包内版本。

生效方式分三类：

1. **节点产出**：`dispatch` 按节点声明的完整模板 ID 读取骨架，把套用了变量的内容写进任务简报「产出文档骨架」一节；简报同时报告模板来源与未替换的占位符。
2. **中控写入**：`review --rework` 按当前流程生成返工文档，使用 `<flow>/rework` 模板。
3. **按需取用**：证据、功能说明等模板不由命令自动生成，用完整 ID（如 `standard/evidence`、`front-end/feature`）运行 `lm-spec template <模板ID> [--var k=v,...] [--json]` 取得骨架后重定向到目标文件。

渲染只替换已知变量（`title`、`designId`、`flow`、`nodeId`、`nodeName`、`taskId`、`taskTitle`、`attempt`、`resultFile`、`nextResultFile`、`reviewNote`、`designDir`、`date` 及项目变量），未知占位符原样保留并在输出中列出名称，避免静默留空。

## 6. 需求研发流程

### 6.1 需求研发总体流程

以下以通用流程为例；实际节点与确认点以项目选用的流程 YAML 为准。调研、方案、验证和审查是阶段节点，按 outputs（可为空）登记完成；这些 Agent 节点可由主 Agent 内联执行，也可按流程声明交给子代理，完成后由主 Agent 检查并登记 `node complete`。任务经方案确认后由 `taskSplit` 节点登记，再归属 `taskTarget` 指定的 `taskExecution` 节点执行。确认节点与文档节点按各自门禁推进。

```mermaid
flowchart TB
    Start["创建 design<br/>建立需求目录与 tasks.json"] --> Discover["需求调研与现状分析<br/>直接执行阶段，写入 outputs"]
    Discover --> DiscoverMode{"节点 execution.mode"}
    DiscoverMode -->|"inline"| DiscoverDone["主 Agent 写 outputs<br/>node complete"]
    DiscoverMode -->|"subagent"| DiscoverChild["子代理执行节点"]
    DiscoverChild --> NotifyMode{"宿主提供会话通知 API？"}
    NotifyMode -->|"提供：DSH 插件通知主会话"| DiscoverDone
    NotifyMode -->|"未提供：主 Agent 调用 flow wait"| DiscoverDone
    DiscoverDone --> ReqGate{"需求确认"}
    ReqGate -->|"确认"| Design["技术方案阶段<br/>直接执行并写入 outputs"]
    ReqGate -->|"未确认"| Discover
    Design --> DesignDone["node complete<br/>登记方案阶段完成"]
    DesignDone --> PlanGate{"方案与任务安排确认"}
    PlanGate -->|"确认"| Create["任务规划节点 taskSplit: true<br/>登记归属 taskTarget 的编码任务"]
    PlanGate -->|"未确认"| Design
    Create --> CreateDone["node complete<br/>规划阶段完成"]
    CreateDone --> Implement["taskExecution 节点<br/>执行并审查所属任务"]
    Implement --> Ready{"依赖和并行条件满足？"}
    Ready -->|"否"| Wait["等待依赖审查或调整冲突范围"]
    Wait --> Ready
    Ready -->|"是"| Dispatch["派发任务<br/>记录运行 ID"]
    Dispatch --> Mode{"执行方式"}
    Mode -->|"inline"| Inline["主 Agent 执行"]
    Mode -->|"subagent"| Subagent["适配器派发子 Agent"]
    Inline --> Submit["提交结论与结果文件<br/>携带本次运行 ID"]
    Subagent --> Wake["DSH 通知主会话<br/>或 flow wait 轮询"]
    Wake --> Submit
    Submit --> Review{"主 Agent 审查"}
    Review -->|"通过"| Done["任务 reviewed<br/>更新节点状态"]
    Review -->|"需要返工"| Rework["记录返工要求<br/>关联原任务"]
    Rework --> Resume{"能确认继续原会话？"}
    Resume -->|"能"| DispatchRework["继续返工<br/>记录新运行 ID"]
    Resume -->|"不能"| Pause["暂停并提示<br/>不自动新建会话"]
    DispatchRework --> Submit
    Done --> More{"还有待执行任务？"}
    More -->|"有"| Ready
    More -->|"无"| Verify["验证与审查阶段<br/>写入 outputs 后 node complete"]
    Verify --> Feature["整理功能说明变更<br/>preview 展示"]
    Feature --> FeatureGate{"确认写入？"}
    FeatureGate -->|"确认"| Apply["apply 写入功能说明"]
    FeatureGate -->|"未确认"| Feature
    Apply --> Delivery["交付与收尾<br/>归档按项目配置"]
```

`tasks.json` 持续记录阶段节点、编码 task、返工与运行状态；阶段产物、任务说明、结果和验收证据保存在配置指定的路径。普通阶段通过 `node complete` 写入完成状态；编码节点按其 task 状态聚合。新账本的派发及续接返回运行 ID，提交时必须携带该 ID；旧账本按原协议处理。DSH 子代理完成后由插件排队通知发起它的主会话；没有通知 API 时，主 Agent 用 `lm-spec flow wait` 有界轮询，超时可继续处理其他动作后再次调用。通知或轮询只提供状态，不代替主 Agent 审查，也不自动派发下一步。图中的回环表示需要处理后重新判断，不表示 CLI 自动派发或自动回退：`reject` 目前只提示回退意图，不自动改写上游状态。轻量路径可以依照流程配置合并确认；Copilot 和 DSH 的原会话自动续接在无法确认时暂停。

### 6.2 分级路径

| 判定 | 典型场景 | 流程要求 |
| --- | --- | --- |
| 完整 | 新增接口、表结构、状态机、权限、核心路由或交互模型 | 全部节点与确认，任务绑定规格，保留验收证据 |
| 轻量 | 不改契约的 Bug 修复、文案样式微调、性能优化、内部重构 | 合并需求与方案确认，精简记录，保留目标、改动范围与验证依据 |

判定在 `lm-spec task start` 时完成并写入账本：`--level full|lightweight` 显式指定优先；否则用需求标题与说明文本匹配 `classify.full` 的关键词，命中即完整路径，未命中取 `classify.default`（缺省按完整处理）。`classify.full` 支持两种写法——字符串按名称匹配，映射项 `{ name, keywords: [...] }` 便于中英文与项目术语并存。判定结果与依据写进 `index.md`，边界不清时按完整路径处理并在方案阶段说明。

### 6.3 确认节奏

1. 需要人决定的内容仍然要确认：需求边界、技术方案、功能说明变更、推送或发布等不可逆动作。
2. 可以合并的确认合并成一次：轻量路径下需求、方案、拆分与执行方式一起评审。
3. 能从源码、既有文档或已确认结论得到的事实，不反问用户。
4. 需求范围或已确认方案发生实质变化时，回到对应阶段重新确认，不按旧计划继续执行。

轻量路径的合并方式：`task start` 把 `classify.lightweight.mergeApprovals` 中的确认点记为 `mergedApprovals`，并把它们及其祖先节点记为 `mergeWindow`。窗口内的节点在建任务与派发时跳过组内确认点，因此需求、方案、计划可以连续产出；等到组内所有确认点的非依赖产物就绪，这些确认点一起转为 `waiting`，`next` 只给一条 `lm-spec task confirm a,b`。窗口外的节点（例如实现任务）仍要求确认点 `confirmed`，HARD-GATE 不因合并而放宽。`reject` 一次只能拒绝一个确认点。

### 6.4 功能说明同步

验收通过后：

1. `lm-spec feature preview` 根据本次需求的结果文档，整理功能说明的增改内容并展示差异。
2. 用户确认后 `lm-spec feature apply` 写入配置的功能说明目录（示例为 `docs/features/`）。
3. 未经确认不改功能说明；只验证了部分范围时，功能说明只写已验证部分。
4. 写入成功后，当前需求处于 `ready` 的 `doc` 节点记入 `appliedTargets` 并转为 `reviewed`，输出中的 `advancedNodes` 列出被推进的节点；后续状态推导不会把它重置。`doc` 节点不派发任务，这是它唯一的完成路径。

没有需求上下文（例如单独维护功能说明）时只写文件；无法推进节点时在 `note` 中说明原因，不静默失败。

## 7. 状态模型与账本

### 7.1 账本结构

`tasks.json` 是节点状态与任务状态的唯一权威来源，由运行进程串行读写，不要求 MCP 服务在线。路径为 `output.root/output.design.dir/<需求目录>/tasks.json`。

任务是节点内可独立执行和审查的工作。例如「编码实现」节点可以拆为接口服务、列表页面和筛选组件任务；每个任务记录依赖、执行宿主、会话标识及迭代历史。一个节点也可以只对应一个任务。新任务的账本示意（路径相对于工作区）：

```json
{
  "schemaVersion": 2,
  "revision": 4,
  "designId": "2026-12-06-order-export-design",
  "flow": "standard",
  "nodes": [],
  "tasks": [{
    "id": "task-0001",
    "nodeId": "implementation",
    "title": "实现订单导出",
    "task": "docs/design/2026-12-06-order-export-design/tasks/task-0001.md",
    "resultFile": "docs/design/2026-12-06-order-export-design/results/task-0001.md",
    "dependsOn": [],
    "writeScope": ["src/export"],
    "execution": { "mode": "subagent", "agent": "auto", "parallel": true },
    "status": "rework_requested",
    "currentRework": "rework-1",
    "reworks": [{ "id": "rework-1", "reason": "缺少权限口径", "task": "docs/design/2026-12-06-order-export-design/reworks/task-0001/iteration-2.md", "status": "requested" }],
    "runtimes": [{ "id": "run-示例", "agent": "dsh", "sessionRef": { "kind": "dsh-headless", "sessionId": "示例" }, "status": "succeeded", "startedAt": "2026-12-06T02:00:00.000Z" }]
  }]
}
```

`dependsOn` 要求前置任务已审查通过；两个任务均声明 `parallel: true` 且 `writeScope` 不重叠时才允许同时运行。`execution` 为计划，`runtimes` 记录运行 ID 与实际运行情况，首次执行不含 `reworkId`，返工使用 `reworkId` 关联；`currentRework` 指向当前返工，`reworks` 保留返工历史。新任务提交必须提供派发返回的 `--run-id`；旧账本的 `iterations` 保留兼容读取。CLI 不自动推导任务拆分或主动批量派发。

#### 节点与任务的关系

`node` 是流程中的一个阶段或门禁；`task` 只表示编码实现工作，通过 `nodeId` 关联 `taskTarget` 或旧式 `taskSplit` 编码节点。普通 agent/check 阶段不创建 task，执行后写入 outputs 并运行 `lm-spec node complete <node>`；任务规划节点可在计划确认后登记任务，目标编码节点可拆成列表和详情等多个 task，各自执行并审查，节点状态由所属 task 聚合推导。

```mermaid
flowchart TB
    PRE["前置节点已审查或确认"] --> N["执行节点：编码实现"]
    N --> T1["任务一：实现列表"]
    N --> T2["任务二：实现详情"]
    T1 --> R1["提交结果并审查"]
    T2 --> R2["提交结果并审查"]
    R1 --> AGG["根据任务状态推导节点状态"]
    R2 --> AGG
    AGG -->|"全部任务 reviewed"| NEXT["节点 reviewed，可解锁后续节点"]
    AGG -->|"有任务运行或返工"| RUN["节点 running"]
    AGG -->|"有任务阻塞或失败"| BLOCK["节点 blocked 或 failed"]
```

例如，列表 task 已 `reviewed`，详情 task 仍为 `running`，则编码节点为 `running`。`completed` 表示 task 结果已提交；所属 task 全部达到 `reviewed` 才能使编码节点达到 `reviewed`。普通阶段节点由 `node complete` 在校验 outputs 文件存在且非空后记为 `completed`。确认节点使用 `waiting`、`confirmed` 或 `rejected` 等门禁状态，不创建编码 task；`doc` 节点通过确认写入功能说明推进。

#### 修改范围和并行

`writeScope` 是任务计划修改的项目内文件或目录，相对于项目根目录。它帮助调度器比较正在运行的任务是否会修改同一范围，不是文件系统权限。

```json
[
  { "id": "task-list", "writeScope": ["src/pages/users/list"], "execution": { "mode": "subagent", "agent": "auto", "parallel": true } },
  { "id": "task-detail", "writeScope": ["src/pages/users/detail"], "execution": { "mode": "subagent", "agent": "auto", "parallel": true } }
]
```

派发前，CLI 检查前置任务已 `reviewed`，并要求与正在运行的任务都显式允许并行、均声明修改范围，且文件或目录路径不相同也不存在父子包含关系。例如 `src/pages/users` 包含 `src/pages/users/list`，两者不可同时派发。范围使用明确路径，不支持通配符；共享接口、数据库或其他非文件资源也需在任务拆分时人工识别。执行者需要遵守任务说明，范围需要扩大时先调整任务安排。CLI 当前不会自动批量派发任务。

### 7.2 任务状态

| 状态 | 判定依据 |
| --- | --- |
| `pending` | 任务已创建，尚未派发 |
| `running` | 已发起执行并记录执行标识；不代表宿主一定能实时观测 Agent 进度 |
| `blocked` | 缺少权限、信息、前置结果或执行环境，无法继续 |
| `completed` | 结构化结论自报成功，且结果文件真实存在、内容非空 |
| `failed` | 启动失败、执行器明确报错，或任务自报失败 |
| `rework_requested` | 主 Agent 或用户审查不通过，要求修订 |
| `reviewed` | 主 Agent 审查通过，允许解锁下游 |

任务状态流转：

```text
pending → running → completed →(主 Agent review) reviewed
                     blocked ← running
                     failed   ← running
completed →(审查不通过) rework_requested → running（新的运行 ID）
```

关键约束：

1. 子 Agent 只能把任务推进到 `completed`，不能自签 `reviewed`。
2. `reviewed` 统一由主 Agent 通过 `lm-spec task review` 给出；轻量任务可以简化审查深度，但仍需核对实际结果。
3. 前置任务未 `reviewed`、审批节点未 `confirmed` 时，不得派发下游任务。
4. 返工保留原任务 ID，在 `reworks` 中保留返工要求与状态，通过 `runtimes[].reworkId` 关联实际运行。新账本的返工次数由列表长度计算。
5. 结论格式不合法、自报成功但摘要为空、或结果文件缺失时，一律不进入 `completed`，而是转 `blocked` 并记录具体原因。

返工视为原任务的一次迭代。流程默认 `maxAttempts: 3` 包含首次执行，允许两次返工；每次返工时读取当前流程 YAML。达到上限后暂停，由主 Agent 或用户决定后续处理。

审查不通过时默认生成 `reworks/{taskId}/iteration-{attempt}.md`，关联原任务和上次结果，写明问题、证据、修改范围及验收要求；账本关联该文档。CLI 先检查返工上限，再以 `reworkIntent` 写入新的 `starting` 运行记录，并把相同 `runId` 交给原会话。适配器必须回报匹配的会话 ID 和工作区，CLI 才把运行改为 `running`；仅启动适配器、缺少会话 ID 或回执不匹配时，未确认进程会被终止，运行记录转为 `blocked` 并暂停提示，不自动创建新会话。缺权限或资料导致的阻塞先处理阻塞，不自动反复返工。

修复后，受影响的测试、验收和审查结论标记为待重新验证；重新提交并通过验证后，主 Agent 再次审查。每次迭代记录问题、证据、修改内容、验证结果与审查结论；新任务更新原结果文件，账本通过 `reworks` 和 `runtimes` 记录返工及运行历史，提交时检查结果内容已变化；旧账本继续沿用按迭代保存结果文件的规则。影响范围判定仍待设计。

检查失败或代码审查不通过时，不等待后续人工验收节点，先记录证据并由主 Agent 判断返工范围；修复后重新执行受影响的检查和审查。`onReject` 只表达确认节点拒绝时的回退意图，回退与旧结论失效的具体调度协议仍待设计。

### 7.3 节点与流程状态

| 对象 | 状态 | 含义 |
| --- | --- | --- |
| 节点 | `pending` | 依赖未满足 |
| 节点 | `ready` | 依赖已满足，等待派发或执行 |
| 节点 | `running` | 已派发，正在执行 |
| 节点 | `waiting` | 等待人工确认或外部条件 |
| 节点 | `completed` | 执行者交付结果 |
| 节点 | `reviewed` | 结果通过审查 |
| 节点 | `blocked` / `failed` | 无法继续或执行失败 |
| 流程 | `running` | 存在就绪或执行中的节点 |
| 流程 | `waiting_confirmation` | 需要用户决定 |
| 流程 | `blocked` | 关键依赖缺失，无法推进 |
| 流程 | `completed` | 全部必需节点与门禁通过 |
| 流程 | `failed` | 执行失败；达到迭代上限时暂停并提示，由主 Agent 或用户决定下一步 |

### 7.4 并发写入与中断恢复

1. **跨进程保护**：账本读写只发生在运行进程内，请求按到达顺序串行处理，因此多个 CLI 进程并发不会互相覆盖。写入采用临时文件加 `rename` 原子替换，避免命令中途失败留下半截 JSON；Windows 下目标被占用时的替换行为仍需实测。
2. **唯一标识**：需求 ID、节点 ID、任务 ID 与运行 ID 用于关联结果和区分重试；提交必须匹配当前运行 ID。
3. **结果引用类型化**：结果可以是账本内联摘要、结果文件路径或经验证可恢复的会话结果；仅存在于内存的结果不保证重启可用。
4. **重启核对**：运行进程端点由工作区路径派生，进程退出后端点由内核释放，因此「能否连上端点」是存活判定的权威依据。CLI 按需拉起运行进程；发现 lock 残留但无人监听时，用 `rename` 原子抢占回收权并重启（并发启动只有一个进程接管），lock 内记录 pid、token 与 `reclaimed`。持锁进程关闭时只在 token 仍是自己的情况下删除锁文件，锁已易主或不可读时直接跳过，不会误删他人锁文件，也不会让关闭流程失败。`running` 任务在中断后不自动重发：`status` 与 `check` 会列出未回写的 `running` 节点并提示先核对结果文件与宿主会话，由主 Agent 选择 `resume`（补齐条件后继续）或 `review --rework`。
5. **空闲自退与显式停止**：按需拉起的运行进程在连续无请求达到空闲阈值（默认 15 分钟，环境变量 `LM_SPEC_RUNTIME_IDLE_MS` 调整，`0` 表示常驻）后自行关闭并释放 lock，避免机器上堆积无人使用的常驻进程；有请求在途时顺延，不会切断正在处理的命令。`lm-spec runtime` 以前台常驻方式启动，用于观察运行日志；`lm-spec runtime stop` 请求本工作区进程立即关闭，没有进程时提示并正常退出。移除或归档工作区前应先 `stop`，否则进程会驻留到空闲超时。
6. **路径边界**：任务引用的资源与输出路径必须限制在项目工作区内。

### 7.5 结构化结论协议

子 Agent 完成任务时回传固定格式的结论，CLI 校验后才写入 `task.verdict` 并改变状态。自由文本不能作为完成依据。

```json
{
  "status": "succeeded",
  "summary": "本任务实际完成了什么，包含可核查的产出位置",
  "reason": "",
  "artifacts": ["spec/01-design.md", "evidence/design.md"]
}
```

| 字段 | 约束 | 用途 |
| --- | --- | --- |
| `status` | 必填，枚举 `succeeded` / `blocked` / `failed` | 结论方向；不允许「大概完成」这类中间值 |
| `summary` | 必填字符串；`succeeded` 时去掉空白后不得为空 | 说明实际产出，供主 Agent 审查时定位证据 |
| `reason` | 必填字符串；`succeeded` 时为空，其余状态必须说明原因 | 阻塞与失败的可追溯依据 |
| `artifacts` | 可选数组，指向本次产出的文档路径 | 与节点 `outputs` 对照，校验产出是否齐全 |

CLI 校验顺序（任一不满足即不进入 `completed`）：

1. 结论字段齐全、`status` 合法；不合法转 `blocked`，原因写「未提供有效结构化结论」。
2. `status = blocked` / `failed` 时直接落对应状态，并保留 `reason`。
3. `status = succeeded` 但 `summary` 为空 → 转 `blocked`，原因写「自报成功但未说明产出」。
4. `resultFile` 必须存在且内容非空；缺失或空文件转 `blocked`。
5. 节点声明的必需 `outputs` 未全部产出 → 转 `blocked`，列出缺失项。
6. `artifacts` 中声明的路径不存在 → 记 `warn`，写入 `check` 报告，不直接判失败。

回写方式有两种，效果等价：

```bash
# 方式一：参数直传，适合简短结论
lm-spec task submit <taskId> --status succeeded --summary "..." --artifact spec/01-design.md

# 方式二：结论文件，适合摘要较长或含多条产出
lm-spec task submit <taskId> --verdict verdict.json --result results/task-3f2a.md
```

结果文件本身的结构由节点模板约定，至少包含：做了什么、改了哪些文件、执行了哪些验证命令及结果、未覆盖项。结论 `summary` 只作简短指向，不替代结果文件。

`submit` 之后任务停在 `completed`，等待主 Agent 审查。这与「自报即通过」有意区分，避免执行者自己宣布验收成功。

## 8. CLI 命令面

全局选项 `--cwd <目录>` 指定工作区，默认当前目录；需求标识统一用 `--design <slug>`，工作区只有一个需求时可省略。以下为首版已实现形态。

`lm-spec --help` 列出命令；`lm-spec <命令> --help` 显示该命令的用法，未初始化项目时也可查看。

```bash
# 初始化与运维
lm-spec init                                                  # 交互终端进入初始化向导
lm-spec init --flows a,b --default-flow a --features-mode page|module \
             --docs-root docs [--page-source-root src/pages] [--skills x,y] [--mcps a,b] \
             [--skill-install project|shared|skip] \
             [--templates copy|skip] \
             [--gitnexus-index yes|no] [--gitnexus-download yes|no] \
             [--gitnexus-storage <项目内相对路径>] [--preview]  # 默认直接写入，--preview 只预览；config.yaml 作为默认配置会被重写，新格式 user.yaml 保留个人定制；索引目录默认 GitNexus 原生 .gitnexus
lm-spec clean [--preview] [--keep-shared]                      # 清除 init 生成的 .spec、AGENTS.md 标记段与公共技能；默认直接删除
lm-spec config [--json]                                       # 输出合并后的生效配置，并重建 .spec/.cache/config.yaml 与 .cache/flow/<name>.yaml（见 §5.1.1）
lm-spec doctor                                                # 配置、模式、资源存在性（L06）、适配器与宿主检查
lm-spec update template [--flow <name>] [--preview]           # 流程 YAML → 团队配置
lm-spec update config [--flow <name>] [--preview]             # 团队配置 → 项目流程 YAML
lm-spec config user                                           # 交互保存技能安装位置与 MCP 写入目标到 user.yaml；先问是否沿用当前合并 config，不沿用则继续 init 的技能/MCP 选择并整体替换个人清单；成功后重建缓存
lm-spec setup [--preview]                                     # 按 config 同步技能/MCP，自动更新公共 lm-spec 技能；local 写入可自动配置的缺项，已有 MCP 不覆盖；重建缓存并返回状态
lm-spec credentials login <服务名>                            # 引导获取 PAT → 粘贴（不回显）→ 真实校验 → 写入 ~/.lm-spec/credentials.yaml；全局命令，不依赖项目
lm-spec credentials list                                      # 只列键名与来源（file/env/missing），绝不回显值
lm-spec skill install <name> [--to project|shared] [--from <本地技能目录>] [--preview]  # 补装缺失技能，已有文件不覆盖
lm-spec skill list                                            # 列出项目与公共目录下含 SKILL.md 的技能
lm-spec catalog                                               # 列出技能与 MCP 的来源映射
lm-spec catalog <name>                                        # 查看单个资源的来源与在来源中的路径
lm-spec agents                                                # 列出执行宿主及其 MCP 配置位置与格式
lm-spec agents <id>                                           # 查看单个宿主的路径模板与写法
lm-spec mcp config <name> --agent <id> [--scope project|shared] [--profile <name>] [--preview]
                                                              # 把缺失 MCP 写入指定宿主配置；默认直接写入，--preview 只预览
lm-spec mcp serve [--servers a,b]                             # 聚合 MCP 网关（stdio 对宿主）：项目内按合并 config 的 resources.mcps，项目外按清单默认集合；见 §8.3
lm-spec mcp serve swagger                                     # 兼容旧入口：单独启动内置 Swagger 服务，工具名不带前缀
lm-spec template [<name>] [--var k=v,..] [--json]              # 列出模板来源或取文档骨架（见 §5.5）
lm-spec runtime                                              # 前台常驻运行进程；一般由命令按需拉起，空闲后自退
lm-spec runtime stop                                         # 停止本工作区的运行进程；无进程时提示并正常退出

# 需求与流程
lm-spec task start <slug> --title "..." [--flow <name>] [--level full|lightweight] [--date YYYY-MM-DD]
lm-spec task status                                          # 节点状态、依据、下一步动作
lm-spec task next [--limit <n>]                              # 当前 ready / waiting 节点
lm-spec flow wait [--design <slug>] [--interval-ms 1000] [--timeout-ms 30000] # 有界等待账本变化
lm-spec node complete <node> [--design <slug>]               # 校验阶段 outputs 并登记完成
lm-spec task confirm <node>[,<node>...] --note "..."         # 合并确认点可一次传多个
lm-spec task reject <node> --reason "..."                    # 回退意图取节点 onReject
lm-spec task check [--report md|json]                        # 门禁报告，error 时退出码非 0

# 任务与执行
lm-spec task add <node> --title "..." [--id task-x] [--depends-on a,b] [--resource f] [--agent copilot|dsh] [--mode inline|subagent]
lm-spec task list [--status <state>]
lm-spec task show <taskId>                                   # 含按节点渲染的任务简报
lm-spec task dispatch <taskId> [--agent copilot|dsh] [--manual] # --manual 交主会话内联执行
lm-spec task submit <taskId> --status succeeded|blocked|failed --summary "..." [--artifact p]
lm-spec task submit <taskId> --verdict <file>
lm-spec task review <taskId> --pass|--rework --note "..." [--actor main]
lm-spec task rework <taskId> [--result <file>]                 # 续接原会话，否则 blocked
lm-spec task resume <taskId> --note "..."                      # blocked 补齐条件后回到 running

# 文档同步
lm-spec feature preview --module <m> [--feature <f>] --content "..." | --file <f>
lm-spec feature preview --page <pagePath> --content "..."
lm-spec feature apply
lm-spec task archive                                         # 输出归档目标路径与计划，不自动移动文件
```

`dispatch` 写出的任务简报除 §8.1 各节外，还会为声明了 `template` 的产出附上渲染后的文档骨架与模板来源，见 §5.5。

### 8.1 任务简报契约

`dispatch` 生成的简报必须自包含，让子 Agent 不依赖主会话上下文也能执行：

1. 节点目标与 `instructions`。
2. 需要读取的文件与依赖结果引用。
3. 前置能力要求：技能、已配置 MCP 及工具、允许使用的普通工具。
4. 允许修改与禁止修改的范围。
5. 验收标准，以及完成后必须执行的回写命令与结论格式（见 §7.5）。
6. 变更目录、工作区路径等定位信息。
7. 声明了 `template` 的产出，附上渲染后的文档骨架与模板来源（见 §5.5）。

### 8.2 状态查询输出形态

查询结果不只给状态，还要给出依据和下一步。`status` 的实际输出：

```text
需求：2026-12-06-order-export-design    流程：standard    级别：full    流程状态：waiting_confirmation

需求与现状调研      completed   阶段已完成；输出 docs/design/.../index.md
需求确认            waiting     等待确认：需求确认
技术方案与实施计划  pending     依赖 需求确认
方案和计划确认      pending     依赖 技术方案与实施计划
实现任务            pending     依赖 方案和计划确认
验证与验收          pending     依赖 实现任务
主 Agent 审查       pending     依赖 验证与验收
功能说明同步        pending     依赖 主 Agent 审查
交付与收尾          pending     依赖 功能说明同步

下一步：
  lm-spec task confirm discovery-approval --note "结论"
```

阶段节点行的依据来自 `node complete` 记录的输出文件；编码节点依据所属 task 状态聚合；`next` 与 `status` 共用同一份推导结果，命令串可直接复制执行。

### 8.3 MCP 接入模式与聚合网关

MCP 有两种接入模式，由合并配置的 `resources.mcpMode` 决定，init 向导与 `config user` 都可选择，默认 `local`：

| 模式 | 宿主配置 | 工具名 | 凭据 | 可用性判定 |
|---|---|---|---|---|
| `local`（默认） | 逐个 MCP 写入宿主配置（现有方式） | 宿主原生名 | 宿主自己管理 | 探测宿主配置文件中的服务名 |
| `gateway` | 只写一条 `lm-spec` 服务 | `服务名__工具名` | `credentials login` 保存到用户级文件 | 清单登记可代理即视为可接入，凭据缺失只 warn |

聚合网关（`lm-spec mcp serve`）参考 magpie 的 MCP 路由形态：

- **服务集合**：`--servers` 显式指定 > 项目合并 config 的 `resources.mcps` > 清单中可代理服务的默认集合。内置服务（lm-swagger，`proxy: builtin`）零前置条件，项目模式下始终并入。项目外也能独立运行，凭据与网关不绑定 spec 流程。
- **代理方式**：stdio 服务（gitnexus、figma）懒启动子进程转发，Windows 下 npx 走 shell；http 服务（yunxiao）转发请求并注入鉴权头（`x-yunxiao-token`）；builtin 进程内直接挂载工具表。子进程随网关退出，不做常驻守护。magpie、node_repl 等宿主自管服务不代理。
- **工具名匹配**：宿主看到 `服务名__工具名`；技能文档里的裸工具名由 lm-spec 技能说明翻译规则；网关另做容错——裸名在已启用服务中唯一命中时直接路由，重名报错列候选，未启用服务报错并说明如何启用。
- **失败可见性**：单个服务初始化失败或凭据缺失不影响其他服务；该服务保留 `<服务>__status` 占位工具，description 写明原因与修复命令，调用可重试初始化。

凭据模型（仅 gateway 模式使用）：

- 文件 `~/.lm-spec/credentials.yaml`，按服务名组织键值，用户级全项目共用，不进 Git；`LM_SPEC_HOME` 可重定向（测试用）。读取顺序：凭据文件 → 网关进程环境变量兜底。
- catalog 只登记键名、获取指引与校验方式（`credentials.keys/verify/obtainSteps`），不保存任何值。
- `credentials login` 展示官方获取步骤（figma：Settings → Security → PAT，勾 File content Read；云效：个人设置 → 个人访问令牌）→ 隐藏输入 → 真实校验（figma `GET /v1/me` 带 `X-Figma-Token`；云效 MCP initialize 带 `x-yunxiao-token`）→ 通过才写盘。已实测两条链路可行（2026-12-08：云效刷新 OAuth 后 tools/list 55 个工具；figma stdio 启动列出 2 个工具，本机旧令牌过期属预期报错）。
- 不复用其他工具（magpie、VS Code profile）里已有的凭据；每人用自己的令牌。

## 9. Agent 适配

### 9.1 Copilot 适配器

沿用 `lm-agent-orchestrator` 的启动方式，由 Copilot 适配器调用 VS Code CLI：

```bash
code chat --mode agent --reuse-window --add-file <任务规格> --add-file <参考文件> "<任务简报>"
```

- 创建任务时写入 `tasks/<taskId>.md`，派发通过 `--add-file` 引用原任务文件，不覆盖用户编辑。已有旧账本仍支持旧简报路径。
- `subagent` 任务会附加技能文件、相关资料和 MCP 说明文件。MCP 配置本身不随单个任务重新写入；工具是否可调用由当前 Copilot 会话提供，缺失时必须回报 blocked。
- 子 Agent 完成后调用 `lm-spec task submit` 回写结果，取代原来的 MCP 完成协议。未回写时任务保持「已启动，等待结果」；结果文件存在只辅助判定，不替代审查。
- `code chat` 返回成功只说明命令已送达 VS Code 主进程，不能作为任务完成证据；参考实现也没有会话 ID 回传，因此 `start` 不记录可用会话标识，只保留 `kind`。
- 现有 `code chat --reuse-window` 没有稳定的按 ID 续聊能力，因此 `resume` 一律返回 `blocked` 并提示人工处理，绝不自动新建聊天；能力声明 `resume: false`。
- Windows 上 `code` 解析到 `.cmd` 垫片，Node 自 CVE-2024-27980 起不允许无 shell 启动 `.cmd`，适配器改为经 `cmd.exe` 手工加引号执行；cmd.exe 会重新解释换行与 `& | < > ^`，这类简报会被明确判为 `failed` 并提示改用 `--add-file` 或把 `LM_SPEC_CODE_CLI` 指向真实 `.exe`。

### 9.2 DSH 适配器与主会话通知

首版以本机 `dsh 0.2.2-rc.3` 的 headless 模式为基础，简报走 stdin，避免命令行转义问题：

```bash
dsh --profile headless --json -            # 新建会话，任务简报由 stdin 传入
dsh --profile headless --json --session-id <id> -   # 续接已记录的 headless 会话
```

- 通过进程退出码与 `--json` 事件流判断执行结果，并把结果写入 `resultFile` 后 `submit`；`finished` 把退出码、stdout、stderr 透出给上层。
- CLI 的 headless 适配器仍负责独立 DSH 进程启动、结果读取与受限的会话恢复；它与 DSH 桌面插件中的原生子代理不是同一执行通道。
- DSH 插件的 `lm_spec_start_subagent` 支持关联一个 `taskId` 或 `nodeId`。activation 结束后，插件把终态消息通过 `SessionController.prompt({ sessionId, mode: 'queue' })` 排入发起它的主会话；主 Agent 再查询 `lm_spec_subagent_status` 并执行账本提交、输出检查和审查。插件通知不会直接改写 lm-spec 账本，也不会自动把 task 标记为 `reviewed`。
- 其他宿主若没有等效的会话通知 API，由主 Agent 调用 `lm-spec flow wait` 轮询账本；CLI 只观察账本并返回下一步动作，不控制模型思考或对话生命周期。
- 续接条件按序校验：`sessionRef.kind === 'dsh-headless'` → 存在会话 ID 和原工作区 → JSONL `session` 事件回报的会话 ID 与工作区均匹配（Windows 下忽略大小写），任一不满足即终止未确认进程并阻塞。原生 DSH 子代理（`dsh-subagent`）不能由 headless 接管，直接 `blocked`。
- 本机 `dsh 0.2.2-rc.3` 的 headless JSONL 协议会在任务开始前输出 `{ type: 'session', sessionId, cwd }`，`--session-id` 对未知会话报错；适配器据此完成恢复握手。聚焦测试覆盖事件解析、错误 ID、错误工作区和账本 `runId` 对齐；尚未执行真实 DSH 模型任务端到端验证。

DSH 原生子代理交接由 `adapters/dsh/hooks/subagent-handoff.ts` 生成，与 headless 进程启动分开。交接提示会携带技能正文、任务资料、MCP 服务名/工具名/节点说明及任务运行 ID；MCP 工具实际是否继承给子代理由 DSH 宿主决定，lm-spec 不会假定已经注入。缺失技能或工具时按阻塞结果报告。

### 9.3 Codex CLI 适配器

Codex 通过 `codex exec --json` 启动非交互任务，把完整指令从 stdin 传入，避免将多行技能与任务上下文拼入命令行。适配器读取 JSONL 的 `thread.started.thread_id` 并记入运行会话；返工使用该 ID 调用 `codex exec resume`，只有回报相同 `thread_id` 且账本工作区与恢复进程工作目录匹配后才继续。未取得相同 ID 时终止未确认进程并暂停。

```bash
codex exec --json --cd <workspace> -
codex exec resume --json <thread_id> -
```

`subagent` 任务的技能正文、附加资料和 MCP 声明会随指令从 stdin 发送。MCP 服务并非由每次任务派发临时配置；工具仍须在 Codex 宿主配置中可用。没有取得 `thread_id` 时仍可记录启动结果，但后续返工会暂停，不自动创建替代会话。当前适配器支持启动和按 thread ID 续接，状态查询、读取结果与取消仍不支持。

### 9.4 后续可视化界面

DSH 拓扑界面作为第二个消费方接入，读取同一份账本与文档，而不是另建一套任务体系。接入时沿用「中控统一维护运行状态，界面只做展示与操作入口」的原则。

### 9.5 能力声明与降级

每个适配器显式声明支持范围：

| 操作 | 说明 |
| --- | --- |
| 启动任务 | 能否创建独立会话或子 Agent |
| 查询状态 | 能否获知执行中、已结束、失败 |
| 读取结果 | 能否取回执行输出 |
| 取消 / 恢复 | 能否中止或继续一次执行 |

首版实际声明（`lm-spec doctor` 的 `adapters` 字段可直接查看）：

| 能力 | Copilot | DSH | Codex |
| --- | --- | --- | --- |
| `start` 启动任务 | 支持 | 支持 | 支持 |
| `queryStatus` 查询状态 | 不支持 | 支持（依据宿主状态或进程事件） | 不支持 |
| `readResult` 读取结果 | 不支持 | 支持 | 不支持 |
| `cancel` 取消 | 不支持 | 不支持（无可靠中止手段） | 不支持 |
| `resume` 续接原会话 | 不支持（没有稳定会话 ID API） | 仅有可核验 headless 会话 ID 时支持 | 支持（Codex thread ID 与工作区匹配） |

`guard` 对未声明的能力返回可直接展示的 `blocked` 结论，不会静默当作成功；返工因此不会被悄悄改成新建会话。

不支持的操作直接提示不可用；不得因为流程 YAML 写了某个要求，就假设宿主已经具备该能力。

宿主识别由适配层负责：DSH 和 Codex 使用各自的环境标识及会话 ID；VS Code 环境标识只能说明运行在 VS Code，不能独自证明执行者是 Copilot。因此 Copilot 仍可由流程、项目或命令显式指定。当前调用者与原任务执行者可能不同；返工始终使用账本中原任务的宿主与会话标识，并由适配器确认续接能力。

## 10. 门禁校验

`lm-spec task check` 给出可核查的阻断项与建议项。规则编号为草案命名，实现时固定。

| 编号 | 级别 | 校验内容 |
| --- | --- | --- |
| `L01` | error | 需求目录与账本存在且结构有效 |
| `L02` | error | 必需节点全部有结果，无遗留 `running` / `blocked` |
| `L03` | error | 每个已完成任务的结果文件真实存在且非空 |
| `L04` | error | 任务 `dependsOn` 指向前置任务，且前置均已 `reviewed` |
| `L05` | error / warn | error：确认节点尚无人工结论；warn：已确认但账本缺少确认理由或确认人 |
| `L06` | error / warn | `doctor` error：默认 `lm-spec` 技能、生效配置 `resources.skills/mcps` 或流程节点声明的资源在本地找不到（技能查项目与公共 `.agents/skills`，MCP 查宿主配置服务名）；`doctor` warn：流程资源存在但 `flowResources` 漏登记；`check` warn：节点声明的必需 MCP 在执行中缺失 |
| `L09` | warn | 文档存在未替换的占位符或空章节 |
| `L10` | error | `completed` 及以上状态的任务缺少有效结论记录，或结果文件缺失、内容为空 |
| `L11` | warn | 节点声明了 `batches` 且存在多个 `running` 任务，提示人工核对是否在已确认批次内 |
| `L12` | warn | `sources` 中 `required` 的记录字段在结果文件里缺项 |
| `L13` | warn | 节点声明了 `mergeChecks`，提示核对每个批次结束后是否留有记录 |

`check` 通过是交付结论的前提；未执行的检查必须如实声明，不得写成已通过。

首版实现 `L01`–`L06`、`L09`–`L13`。`L12` 按 `sources[].record` 的字段名在结果文件中逐项检索，只做存在性核对，不判断字段内容是否正确；`L11` 与 `L13` 只在声明了 `batches` / `mergeChecks` 时提示人工复核，不自动判定并行是否违规。自由文本无法可靠识别同一 symbol、接口或共享资源，因此这两条保留为 warn 而非 error。

`L06` 在 `doctor` 与 `check` 中含义不同：`doctor` 在初始化后核对默认 `lm-spec` 技能、生效配置资源清单和流程节点声明的资源是否真实存在，并在 `resources` 返回技能、MCP 状态与探测位置；缺失为 error 并让退出码非 0；`check` 在需求交付前根据账本中 `blocked` 任务的诊断判断必需 MCP 是否在执行中缺失，仍为 warn。

`L07`（功能说明有变更但未 `feature apply`）与 `L08`（验收证据未覆盖方案声明的测试项）尚未实现：账本目前没有功能说明变更与测试项覆盖的记录字段，需要先在 `feature apply` 与验收节点写入可核对的记录，再据此判定。在此之前这两条不作为已实现能力声明。

## 11. 首版范围与路线

| 版本 | 范围 |
| --- | --- |
| 首版 | 已实现：`init` / `setup` / `update` / `doctor` / `sync` / `skill` / `catalog` / `agents` / `mcp config` / `template`、配置与变量解析、内置流程加载与同名覆盖、全局及流程命名空间文档模板与项目覆盖（§5.5）、资源来源清单与宿主清单（§4.1、§4.2）、本机资源清单与缓存过滤、`tasks.json` 账本状态机（含确认理由与确认人留痕）、按需运行进程与 IPC 及空闲自退、流程状态快照与有界等待、任务派发与结构化回写、返工迭代历史、Copilot/DSH/Codex 适配器与会话续接、节点资源交接及公共 lifecycle hooks、功能说明定位与确认写入、`check` 门禁 `L01`–`L06` 与 `L09`–`L13`。类型检查在本次改动后通过；真实 DSH 桌面会话通知及 Copilot/Codex 会话行为仍需宿主实测。 |
| v1.x+ | DSH 可视化界面接入；更多适配器（Cursor 等）；节点插件与 Hook 扩展；归档自动移动与多需求并排；`inputs` 产物存在性自动核对；`L07` / `L08` 门禁及其所需记录字段；按已确认计划自动拆分任务；`forbidParallel` 派发前冲突检查；`check` 节点自动执行命令并按退出码判定 |

## 12. 待核实事项

1. DSH headless 能否可靠恢复会话与观测子任务状态；`--json` 事件的字段含义需实测确认。
2. Windows 下临时文件原子替换在杀软或编辑器占用目标文件时的实际行为。
3. `code chat` 连续启动多个任务时是否会合并进同一会话，以及现有延时缓解是否足够。
4. 内置模板升级时的差异提示交互形式（终端 diff、文件输出还是命令查询）。
5. 不覆盖已有文件的前提下，已有配置缺项或不兼容时如何提示和继续。
6. 轻量路径的精简记录最少需要包含哪些字段，才能保证事后可审计。
7. `dsh-task-orchestrator` 的 README 声明「尚未接通 Goal/Session 完成事件」，但 `src/host.ts` 已处理 `goal/changed`；需在真实 DSH 环境确认自动推进、Hook 调度与节点重试的实际表现，再决定可借鉴到什么程度。
8. ~~按需运行进程的启动、通信、退出和 Windows 环境恢复协议；多进程账本一致性与返工迭代历史的保存方式。~~ 已实现并以自动化测试覆盖：端点派生、串行化并发写、重复启动拒绝、强杀后 lock 回收（见 §7.4）。
9. Windows 下 `code` / `dsh` 实为 `.cmd` 垫片，Node 出于 CVE-2024-27980 不允许无 shell 启动，适配器已改为经 `cmd.exe` 手工加引号；但 cmd.exe 会重新解释换行与 `& | < > ^`，因此含这些字符的 Copilot 简报会被明确拒绝并提示改用 `--add-file`，或把 `LM_SPEC_CODE_CLI` / `LM_SPEC_DSH_CLI` 指向真实 `.exe`。该限制需在使用中确认可接受。

## 13. 参考资料

- OpenSpec：<https://github.com/Fission-AI/OpenSpec>，以及其 <https://github.com/Fission-AI/OpenSpec/blob/main/docs/concepts.md>（specs 与 changes 分层、归档合并思想）
- SDD v2.0：<D:/孚嘉/code/agent-skills/README.md>、<D:/孚嘉/code/agent-skills/skills/spec-driven-dev/SKILL.md>（轻重分流、评审闸门、拆分闸门、门禁规则）
- 页面开发工作流：<D:/LM/lm-skills/.archived/page-development-workflow/SKILL.md>、<D:/LM/lm-skills/.archived/page-development-workflow/references/phase-gates.md>（六阶段状态机、产物布局、任务账本）
- Agent 编排 MCP：<D:/LM/lm-ai-future/front/mcp/lm-agent-orchestrator/README.md>、<D:/LM/lm-ai-future/front/mcp/lm-agent-orchestrator/src/server/base/task-store/types.ts>（任务模型、返工、状态）
- 子聊天启动实现：<D:/LM/lm-ai-future/front/mcp/lm-agent-orchestrator/src/server/feature/orchestrator/open-task-chats/chat-launcher.ts>
- DSH 拓扑编排：<D:/LM/lm-ai-future/工具/dsh/插件/dsh-task-orchestrator/README.md>、<D:/LM/lm-ai-future/工具/dsh/插件/dsh-task-orchestrator/拓扑编排需求与实现方案.md>（中控、节点、适配器分层）
- VS Code 命令行 chat 选项：<https://code.visualstudio.com/docs/configure/command-line>
- DSH CLI 与 SDK：<https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/README.md>
- 本仓库内置流程示例：[flows/front-end.yaml](./assets/flows/front-end.yaml)（六阶段门控的 YAML 落地，已验证可解析且拓扑无环）

## 14. 名词对照

| 术语 | 含义 |
| --- | --- |
| 变更 / 需求 | 一次从调研到交付的研发单元，对应配置的需求文档目录下的一个目录 |
| 文档模板 | 定义某类文档结构的 Markdown 骨架，随 `outputs[].template` 或命令使用；项目同 ID 文件覆盖内置版本 |
| 功能说明 | 配置的功能说明目录下描述系统当前行为的长期文档 |
| 节点 | 流程中的一个阶段，例如需求调研、方案确认、编码实现 |
| 任务 | 节点内可派发、可回写结果、可审查的执行单元 |
| 账本 | `tasks.json`，节点与任务状态的唯一权威记录 |
| 适配器 | 把统一任务请求映射到 Copilot、DSH 等宿主能力的模块 |
| 宿主清单 | `agents.yaml`，记录各执行宿主的 MCP 配置位置与写法；`mcp config` 与探测共用（§4.2） |
| 资源清单 | `catalog.yaml`，记录技能与 MCP 的远程来源与获取指引（§4.1） |
| 门禁 | 允许流程继续前必须满足的条件，含人工确认与 `check` 校验 |
