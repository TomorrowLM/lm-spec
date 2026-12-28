# lm-spec 设计文档

> 状态：设计稿 v1，2026-12-06 头脑风暴定稿。
> 定位：面向业务项目「文档化研发」的独立 Spec 驱动开发 CLI。
> 本文记录目标、决策依据、技术架构、配置模型、状态模型、命令面与实施路线，作为后续实现的唯一设计基准。

## 0. 一句话说明

`lm-spec` 用一套 YAML 可定制的流程，把「需求调研 → 技术方案 → 实施计划 → 人工确认 → 编码 → 测试验收 → 项目地图同步」串成可查询、可恢复、可审计的闭环，并把多 Agent 任务编排能力内置到 CLI，不依赖 MCP。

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
6. 长期项目地图与单次需求过程文档双轨维护，需求完成后同步回项目地图。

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
| 7 | 文档组织 | 双轨：长期项目地图 + 单次需求过程 | 需求完成后需要沉淀「现在系统是什么样」，而不只留下过程记录 |
| 8 | 任务编排 | 内置到 CLI | `tasks.json` 由 CLI 管理，去掉 MCP 强依赖 |
| 9 | Copilot 多窗口 | 可由 CLI 实现 | CLI 直接调用 `code chat`，与原 MCP 的启动方式等价 |
| 10 | DSH | CLI 管理账本与流程；宿主插件提供子代理完成通知 | 参考 `dsh-task-orchestrator` 的会话能力，但 `tasks.json` 仍是唯一任务状态源 |
| 11 | 确认节奏 | 按复杂度合并确认 | 重要内容仍逐一确认，但不让需求、拆分、执行方式反复问同一件事 |
| 12 | 项目地图更新 | 自动整理 + 展示变更 + 用户确认 | 减少人工遗漏，同时保留人类决定权 |
| 13 | 审查归属 | 统一由主 Agent 审查后才 `reviewed` | 子 Agent 自报完成只代表交付结果，不代表验收通过 |
| 14 | MCP 前置 | YAML 声明要求，`init` / `setup` / `doctor` 核对 Agent 配置中的服务名；缺失时可按指定宿主与位置写入配置 | setup 只写配置、不连接服务验证工具；本机不可用项不进入 user 可用清单和执行缓存，团队流程声明保留 |
| 15 | 定制方式 | 内置默认 + 项目覆盖 | 开箱可用，定制内容归项目所有；升级保留定制并提示内置模板变化 |
| 16 | 架构路线 | 独立 CLI + 通用核心 + 执行适配器 | 边界清晰，后续增加 DSH 界面或其他宿主时复用核心 |
| 17 | 命名与位置 | `lm-spec`，`D:/LM/lm-spec` | 与既有工具仓库区隔，避免与 `agent-skills` 冲突 |
| 18 | 结果回写 | 固定结论格式 + 结果文件非空 | 参考 `dsh-task-orchestrator` 的 `outputSchema`；自由文本报告无法可靠判定完成 |
| 19 | 运行方式 | CLI 配合按需启动的账本运行进程 | CLI 命令退出后 Agent 可继续执行；主 Agent 可再查询或持续等待账本状态（超时可选），中断后先核对状态 |
| 20 | 宿主信息 | 各执行宿主的 MCP 配置位置与写法记录在独立的 `assets/agents.yaml` | 写入与探测读同一份事实；新增宿主或位置变化改 YAML，不改代码 |
| 20 | 返工与会话 | 原 task 返工沿用 taskId，在任务文件中追加返工要求；会话仍可用时通知或由检查点轮询接续 | 会话停止时核对进度，并以同一 taskId 创建新 runtime 接手；独立新工作才创建新 task |
| 21 | 首版与初始化 | 首版包含 Copilot、DSH 执行及返工；已有项目文件直接使用，不覆盖 | 保留已有配置和内容 |
| 22 | 初始化资源选择 | 用户选择并确认流程、技能、文档放置与 MCP；实验期 `AGENTS.md` 只选「注入（不存在时创建）」或「不注入」 | 保留特殊项目的可控性；注入项目仍可读取 lm-spec 指引 |
| 23 | 流程资源维护 | 团队直接维护 `.spec/flows/*.yaml` 与 `.spec/config.yaml` 的 `flowResources` 节点映射；不再提供两边互相同步的命令 | setup 只准备本机状态和缓存，不覆盖团队模板或配置 |
| 24 | 初始化与资源记录 | `.spec/config.yaml` 保存团队默认流程与资源要求，`.spec/project.yaml` 保存项目输出约定，`.spec/user.yaml` 保存本机选择和真实可用资源 | user 不进 Git；缺失资源不进入执行缓存，但团队流程模板保留声明；不保存个人身份信息或 MCP 凭据 |
| 25 | 公共变量 | 支持项目级及流程级变量，使用不同前缀引用 | 在多个流程或同一流程中复用配置，避免同名歧义 |
| 26 | 文档根目录 | 初始化时配置项目生成文档的统一根目录 | 需求、项目地图及验收等文档按该目录组织 |
| 27 | 项目地图组织 | 固定按业务能力维护入口、术语、能力说明和跨能力场景，路径由项目输出配置决定 | 同一结构适用于前端、后端、插件和桌面工具，不依赖源码目录模式 |

## 3. 技术架构

采用「独立 CLI + 流程中控 + 执行适配器」架构。用户/主 Agent 发起命令并负责需求判断、确认和审查；流程中控根据流程定义和账本检查门禁、计算状态与下一步动作，再由主 Agent 决定下一条命令。没有可用子会话消息工具时，子代理在安全检查点读取账本并等待新 runtime；主 Agent 用 `flow wait` 观察旧 runtime 暂停和任务提交状态。

```mermaid
flowchart TB
    User["用户 / 主 Agent<br/>确认、审查与决定下一步"] <-->|命令 / 状态、nextActions| CLI["lm-spec CLI"]
    CLI <-->|流程定义、账本快照 / 状态、nextActions| Controller["流程中控<br/>CLI 命令逻辑 + controller/orchestration"]
    Controller -->|计算依赖与节点状态| FlowState["流程状态与门禁<br/>ready、waiting、blocked 等"]
    Controller -->|汇总所属 task 与依赖| Tasks["任务管理<br/>派发、提交、审查、返工"]
    Controller -.->|输出可执行动作<br/>由主 Agent 经 CLI 选择执行| Executor["节点执行器"]
    CLI <-->|执行节点命令 / 执行结果| Executor
    CLI <-->|task 命令 / 状态| Tasks
    Executor --> Local["action · 注册操作"]
    Executor --> Human["human · 用户决策"]
    Executor --> AgentNode["agent · 阶段工作或编码任务"]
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
    User -.->|DSH 主会话调用 send_message| HostTools["DSH 宿主工具"]
    HostTools -->|会话结果| User

    CLI -->|加载| Config["项目配置与流程定义"]
    CLI <-->|账本查询或操作 IPC / 返回快照| Runner["按需运行进程<br/>处理账本请求"]
    Runner <-->|读取与写入| Ledger[("tasks.json<br/>nodes / tasks / runtimes")]
    Controller -.->|经 CLI / IPC 获取和同步状态| Runner
    CLI <-->|主 Agent 调用 flow wait / 返回状态和 nextActions| Waiter["编排等待器<br/>持续轮询 tasks.json"]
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

图从上到下按「用户/主 Agent → CLI → 流程中控」排列，双向箭头表示命令和结果经同一条关系往返。一般命令通过 IPC 向运行进程查询或提交账本操作；运行进程返回 `tasks.json` 快照给 CLI，再由 CLI 把流程定义和快照交给中控。账本包含节点、task 与 runtime 状态。中控按 task 状态聚合所属节点，结合依赖关系计算节点状态和 `nextActions`；CLI 将结果返回同一个主 Agent，由主 Agent 决定下一条命令。因此 IPC 与中控有关联，但它只连接 CLI 和账本运行进程，不是中控本身。`flow wait` 是另一条路径：主 Agent 发起 CLI 命令，等待器持续轮询账本，只有显式指定 `--timeout-ms` 才在时限到达后返回；CLI 再将等待结果、状态快照和 `nextActions` 返回同一个主 Agent；等待器不会自行推送消息或决定下一步。中控由 CLI 命令处理和 `controller/`、`orchestration/` 模块共同实现，不是自动派发任务的常驻进程；运行进程只处理账本请求，连续空闲后自行退出（见 §7.4）。宿主会话工具由当前主 Agent 调用以启动或通知子代理，工具结果交回主 Agent；lm-spec 不直接调用桌面宿主的会话 API。

总架构图之后紧接节点视角：上一张图描述系统由哪些部分组成、消息在角色之间怎么流动；下面这张图把镜头缩小到单个节点，展示它从就绪到完成或回退的判断顺序。两张图粒度不同，前者回答「谁负责什么」，后者回答「一个节点怎么走」。

### 节点执行与回退（流程模板 v2）

流程文件只接受 `version: 2`，节点类型固定为 `agent`、`code-check`、`human`、`action`；旧协议流程不加载，也不自动转换。流程模板声明业务规则，CLI 在派发和提交前校验规则。可选的 `presentation` 字段控制聊天展示：`auto` 按节点类型采用默认方式，`compact` 简要说明，`full` 展示完整执行卡；三种方式都保留必需问题、确认和 Agent 的完整执行上下文，不改变产物或账本。主 Agent 展示提问、收集回答并执行工作。运行进程串行提交账本变更，等待器只观察状态。节点类型与是否提问相互独立。

```mermaid
flowchart TB
    Main["用户 / 主 Agent"] <--> CLI["lm-spec CLI"]
    CLI <--> Control["流程中控"]
    Cache["生效配置与流程"] --> Control
    Control <-->|经 CLI 和 IPC| Store["运行进程与任务账本"]
    Control --> Dep["检查依赖，读取直接产物及 references"]
    Dep --> Ask{"还有必填交互？"}
    Ask -->|有| Wait["返回待答问题，保存回答后重新判断"]
    Wait --> Control
    Ask -->|无| Type{"节点类型"}
    Type -->|agent / code-check| Res["按条件和本机可用性选择资源"]
    Res -->|必要资源缺失| Pause["暂停并提示"]
    Res -->|可执行| Run["阶段执行或编码任务派发与审查"]
    Type -->|human| Decision["用户决定"]
    Type -->|action| Action["已注册操作，写入前校验确认"]
    Decision --> Rules{"匹配流转规则"}
    Action --> Rules
    Run --> Rules
    Rules -->|complete| Done["完成并解锁依赖"]
    Rules -->|pause| Pause
    Rules -->|retry| Retry["重开验证节点及其下游"]
    Rules -->|rework| Rework["无 target：原 task 返工；有 target：回退编码节点，追加新 task"]
    Done --> Control
    Retry --> Control
    Rework --> Control
    Pause --> Control
```

运行状态和业务结论分别记录。失败或阻塞不能解锁下游，部分通过只能送人工确认。补充验证保留任务审查结论。对原 task 的返工沿用 taskId，并在原任务文件中追加返工要求；用户提出独立的新工作时，更新设计文档并创建新的平铺 task。会话状态与 task 身份分开记录。没有自定义规则时正常成功即可完成，无需为每个节点重复声明。

### 3.1 分层职责

| 层次 | 职责 |
| --- | --- |
| CLI 入口 | 提供初始化、需求、流程、任务、确认、检查命令；人和 Agent 使用同一套命令 |
| 运行进程 | 按需启动，通过 IPC 接收 CLI 的账本查询和变更请求，串行校验并返回状态或持久化变更；不自动派发节点。端点按工作区派生，lock 文件记录 pid 与 token，重复启动会被拒绝 |
| 项目初始化 | 展示内置资源并由用户选择确认；按用户选择接入或跳过 `AGENTS.md` 管理段，为缺失的项目配置建立骨架 |
| 配置解析 | 合并内置默认与项目覆盖，解析输出路径、命名格式与适配器参数 |
| 编排协调 | 从账本与流程定义生成节点/任务快照；确定性地判断是否有可继续动作，不替主 Agent 做需求判断 |
| 编排等待器 | 主 Agent 通过 CLI 调用 `flow wait`；等待器持续轮询账本，忽略只改变进度文字和时间戳的心跳；默认不超时，可显式设置等待上限；默认只返回等待期间变化的节点和任务，`--full` 返回完整快照；CLI 不主动推送或决定下一步 |
| 公共生命周期事件 | `hooks/` 定义事件类型、订阅与分发；账本持久化成功后发布节点、任务和流程事件，订阅失败不回滚账本 |
| 文档管理 | 创建需求目录、维护项目地图、记录验收证据、提供文档定位与互链 |
| 流程中控 | 由 CLI 命令逻辑与 `controller/`、`orchestration/` 协作，判断依赖、汇总状态并返回 `nextActions`；主 Agent 决定下一条命令，不自动派发 |
| 任务管理 | 创建任务、维护状态、关联任务规格与结果文件、记录审查与返工 |
| 节点执行器 | 执行文档处理、人工确认、检查、Agent 任务等具体工作，只返回结果 |
| 提示词组装 | 从流程、账本和已确认输入中选取当前任务所需上下文，生成节点输入卡、任务简报与交接指令；不收集或复制完整聊天历史 |
| Agent 适配器 | 把统一的任务请求映射到具体宿主能力，并声明实际支持范围 |
| 宿主钩子适配 | `adapters/<agent>/hooks/` 安装或转换特定宿主钩子；它与公共生命周期事件订阅分开，按各宿主实际能力实现 |
| 存储层 | 账本与文档文件；提供跨进程安全写入与工作区路径校验 |

下面按实际执行顺序自上而下展示。主 Agent 位于最上方，中控位于主 Agent 与具体节点执行之间；中控读取流程定义和任务账本来计算状态及下一步动作。运行进程单独作为账本写入服务，不承担自动调度职责。

源码按上述职责拆分：`cli/` 提供命令入口，`runtime/` 承担进程通信与锁，`controller/` 负责账本规则和流程状态推导，`orchestration/` 汇总主会话所需状态、实现等待器并同步节点状态，`tasks/` 包含任务创建、标识、状态查询、资源交接与续接判断，`nodes/` 按节点类型封装运行策略：`agent.ts` 启动任务执行者，`human.ts` 保存人工确认，`code-check.ts` 汇总只读审查节点的执行方式和完成策略；共享条件、输入和产物路径处理放在 `nodes/shared/`。`prompts/` 从有效上下文生成节点输入卡、任务简报、任务交接、资源说明、用户交互回答格式和下一步动作文本。控制层只选择动作，不拼装给 Agent 的自然语言；适配器将 prompts 生成的内容映射到宿主调用参数并负责投递。`prompts/` 不读取完整聊天历史，也不决定节点状态、任务状态或宿主 API；流程指令仍由 `assets/flows/` 定制，结构化交互则由 `adapters/<agent>/` 映射到宿主 API。公共 `hooks/` 在 ledger 操作成功后发布宿主无关事件；可通过 npm 子路径 `lm-spec/hooks` 订阅。Copilot、DSH、Codex 的宿主专属实现分别位于 `adapters/copilot/`、`adapters/dsh/`、`adapters/codex/`，公共适配器注册表负责按名称创建实现。Copilot 处理 VS Code 聊天和 agentStop hook，DSH 处理 headless 启动及原生子代理交接，Codex 处理 JSONL 会话 ID 和 `exec resume`。公共事件不代表宿主有同名原生事件；只有适配器明确支持的能力才可调用。宿主会话消息由对应的主 Agent 调用，lm-spec 只构造交接协议并写入账本。运行进程串行修改账本；流程推进仍由主 Agent 按流程定义处理。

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
│   └── waiter.ts             # 无通知 API 时持续轮询账本；超时可选
├── documents/
│   ├── design/               # 需求上下文与文档路径
│   ├── guide/                # 项目地图文档
│   └── templates/            # 文档模板渲染
├── mcp/
│   ├── config/               # MCP 配置解析与写入
│   ├── credentials/          # 凭据管理
│   ├── gateway/              # 聚合网关
│   └── servers/lm-swagger/   # 内置 Swagger MCP
├── nodes/                    # 节点类型策略与共享条件、输入、产物处理
│   ├── agent.ts              # Agent 任务执行启动
│   ├── code-check.ts         # 只读审查节点执行方式与完成策略
│   ├── human.ts              # 人工确认记录
│   └── shared/               # 条件判断、输入校验与产物路径
├── prompts/                  # 面向 Agent 的上下文筛选和文本组装
│   ├── agent-context.ts      # 通用资源上下文和运行 ID 提醒
│   ├── agent-handoff.ts      # DSH/Codex 子代理交接指令
│   ├── agent-interaction.ts  # 原生提问文案、能力限制与答案格式
│   ├── flow-actions.ts       # 控制层动作提示的文本渲染
│   ├── node-input.ts         # 节点执行卡和交互提示
│   ├── task-brief.ts         # 任务简报和产出骨架
│   ├── task-execution.ts     # 任务派发与返工交接提示
│   └── variables.ts          # Flow 指令占位符统一解析
├── project/
│   ├── clean/                # 项目初始化内容清理
│   ├── config/               # 项目配置与合并缓存
│   │   ├── cache.ts          # 合并后配置与流程缓存
│   │   ├── flow-resources.ts # 流程资源过滤与字段顺序
│   │   └── types.ts          # 配置与流程定义类型
│   ├── init/                 # 项目初始化
│   └── sync/                 # 初始化时采集流程节点资源声明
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
    FlowControl -->|按流程定义与账本推导| State["节点状态与 nextActions<br/>依赖门禁 · 任务聚合 · 流转匹配"]

    State -->|agent · 普通阶段| Phase["阶段工作<br/>调研、方案、验证"]
    State -->|code-check| CodeCheck["独立代码审查节点<br/>宿主通知或账本报告"]
    State -->|agent · task.dispatch route| Impl["编码实现节点<br/>状态由所属 task 审查结果聚合"]
    State -->|human| Approval["用户决策节点<br/>交互与条件问题"]
    State -->|action · guide.sync| DocNode["项目地图同步<br/>preview → 确认 → apply"]

    Phase --> PhaseMode{"execution.mode"}
    PhaseMode -->|inline| PhaseInline["主 Agent 内联执行"]
    PhaseMode -->|subagent| PhaseChild["子代理执行<br/>主 Agent 核实产物"]
    PhaseInline --> Complete["node complete<br/>校验 outputs 后经 CLI 记录"]
    PhaseChild --> Complete
    CodeCheck --> CheckMode{"execution.mode"}
    CheckMode -->|inline| CheckInline["主 Agent 只读审查"]
    CheckMode -->|subagent| CheckChild["子代理只读审查<br/>通知主会话"]
    CheckInline --> CheckResult
    CheckChild --> CheckResult
    CheckResult["主 Agent 核对结论<br/>node complete --result-json"]

    Impl --> ImplMode{"task execution.mode"}
    ImplMode -->|inline| Inline["当前主 Agent 执行 task"]
    ImplMode -->|subagent| Adapter["Agent 适配器<br/>Copilot / DSH / Codex"]
    Adapter --> Host["宿主子会话"]
    Inline --> Submit["task submit<br/>结论 · 结果文件 · runId"]
    Host --> Submit
    Submit --> Review{"主 Agent review"}
    Review -->|通过| Reviewed["reviewed<br/>所属节点按聚合推导"]
    Review -->|需返工| TaskRework["原 task 文件追加返工记录<br/>具体交接见 §7.2"]
    TaskRework --> Reach{"原会话可联络或能检查点轮询？"}
    Reach -->|是| Continue["保存进度并按更新后的 task 继续"]
    Reach -->|会话已停止| Recover["核对改动并创建新 runtime<br/>沿用原 taskId"]
    Reach -->|状态不明| TaskPause["暂停冲突派发并核实会话状态"]
    Continue --> Submit
    Recover --> Submit

    Approval -->|用户回答| Rules{"流转规则匹配"}
    Complete -->|执行结论| Rules
    CheckResult -->|审查结论| Rules
    DocNode -->|确认并写入| Rules
    Rules -->|complete| Done["节点完成，解锁下游"]
    Rules -->|retry| Retry["重开指定上游阶段及其下游"]
    Rules -->|rework| NodeRework["无 target：原 task 返工<br/>有 target：回退编码节点并追加新 task"]
    Rules -->|pause| Pause["暂停等待处理"]

    Done --> Runner["运行进程<br/>串行校验并写入账本"]
    Retry --> Runner
    NodeRework --> Runner
    Pause --> Runner
    Reviewed -.-> Runner
    TaskRework -.-> Runner

    MainAgent -->|flow wait| Waiter["编排等待器<br/>轮询账本，默认不超时"]
    Waiter -->|读取状态| Ledger[("tasks.json<br/>nodes / tasks / runtimes")]
    Runner <-->|IPC| Ledger
    MainAgent -.->|DSH 主会话调用 send_message| HostTools["DSH 宿主工具"]
    HostTools -->|会话结果| MainAgent
    CLI -->|账本操作提交后发布| Lifecycle["生命周期事件总线<br/>显式注册的订阅者"]
```

图中的场景分支按节点协议推导：普通 agent 阶段、只读 code-check 代码审查节点、由 `task.dispatch` route 声明的编码实现节点、human 决策节点和 action 注册操作是中控对同一份账本选择的不同处理路径，节点类型包括 agent、code-check、human、action。具体步骤由同一个主 Agent 根据流程、用户确认和 CLI 返回结果发起。一般命令通过运行进程的 IPC 查询或更新 tasks.json；CLI 将返回的账本快照与流程定义交给中控。中控消费其中的节点、task 与 runtime 状态，结合流程依赖、节点类型及执行规则计算节点聚合状态和 nextActions。因此，IPC 支撑中控获取和提交账本状态，但不是中控的一部分。普通 agent 阶段经 node complete 校验声明的 outputs（如有）后记录；code-check 子代理先由主 Agent 运行 `node start` 并保存 runId。宿主有通知 API 时，通知排回主会话，主 Agent 核对后运行 `node complete`；没有通知 API 时，子代理运行 `node report` 仅写待核对报告，主 Agent 通过 `flow wait` 观察账本变化，核对后再 `node complete`。因此，子代理报告不会直接触发 routing。编码实现节点不执行 node complete，状态由所属 task 的审查结果聚合推导，全部 reviewed 才算节点通过。人工决策和已注册的地图操作由 CLI 处理，阶段工作可按声明交给 Agent。flow wait 由主 Agent 经 CLI 调用等待器；等待器持续轮询账本，默认一直等待到有效状态变化，显式设置超时后才按时限返回；等待结果和状态快照交回 CLI，再返回主 Agent，它不主动通知或推进流程。主 Agent 可调用 DSH/Copilot 宿主工具通知子代理，但同样不能替主 Agent 审查或自动推进流程。进程通信、账本串行写入与中断恢复见 §7.4。

### 3.2 架构要点

1. **中控不是独立 Agent 或后台调度器**：它由 CLI 命令逻辑与 `controller/`、`orchestration/` 模块实现；按需运行进程只处理账本操作，不自动派发节点。
2. **节点只报告结果，不决定走向**：节点回答「这个工作怎么做」，中控计算「依赖是否满足、当前可做什么」，主 Agent 决定下一条命令并审查结果。
3. **账本是唯一权威来源**：节点状态与任务状态写在同一份 `tasks.json`，避免两份记录互相矛盾。
4. **三类事实严格区分**：启动命令成功、执行者自报完成、审查通过。只有第三类允许解锁下游任务。
5. **按宿主选择唤醒方式**：DSH 宿主侧插件可把子代理完成通知排回发起会话；没有可用通知时由 `flow wait` 持续轮询账本（可显式设置超时）。两者都只唤醒主 Agent，不替它判断结果。
6. **适配器声明能力**：支持哪些操作要明确列出；未知能力不得默认支持，缺失时给出可操作的提示。
7. **首版节点内置，插件化留白**：保留节点接口边界，但不做插件安装与热卸载。

### 3.3 与现有实现的关系

| 能力 | 来源 | 处理方式 |
| --- | --- | --- |
| 任务字段、结果文件推断、返工记录、结果轮询兼容 | `lm-agent-orchestrator` 的 `task-store` | 抽取为 CLI 核心模块，去掉 MCP 依赖 |
| 子聊天启动参数 | `open-task-chats/chat-launcher.ts` | 迁移到 Copilot 适配器；连续启动被合并进同一会话的问题需实测 |
| 中控 / 节点 / 适配器分层、状态 JSON 思路 | `dsh-task-orchestrator` 拓扑编排方案 | 作为架构参考，不直接复用其 Web 侧栏 |
| DSH 执行入口 | 本机 `dsh 0.2.2-rc.3` 的 `headless` profile | 作为首版 DSH 适配器基础 |
| 分级分流、评审闸门、拆分闸门 | `spec-driven-dev`、`.archived/page-development-workflow` | 借鉴理念，规则集按个人场景重定义 |
| 跨进程锁、任务 `dependsOn`、审批节点、项目地图 preview/apply | 现有实现均无 | 新设计 |
| 结构化结论与「自报成功但摘要为空即未完成」 | `dsh-task-orchestrator` `src/host.ts` 的 `outputSchema` 与结果校验 | 纳入 `submit` 协议，并追加结果文件非空校验 |

`dsh-task-orchestrator` 的判定属于「执行者自报 + 格式校验」，没有独立审查层，也没有人工确认节点（仅支持主会话与子代理两类节点）。`lm-spec` 保留它的结构化结论思路，但在此之上增加主 Agent 审查与 `human` 节点。

## 4. 项目结构与初始化

### 4.1 `init` 职责

`lm-spec init` 在业务项目内完成：

1. 检查已有 `AGENTS.md`、项目配置、技能与模板，展示可用的内置默认模板。
2. 用户先选择内置模板（例如 `front-end`），再从模板建议的流程、技能及 MCP 中选择要接入的资源。
3. 汇总「流程声明 + 用户选择」的技能与 MCP，逐项探测本机是否可用；预览输出 `resources`（查过哪些位置）和 `actions`（需要用户做什么）。本次推荐资源写入团队 `config.yaml`，本机实际可用资源写入个人 `user.yaml`；缺失资源不删团队节点声明。
4. 根据选择生成候选流程、配置及文档内容；用户指定项目文档统一根目录，并选择 `AGENTS.md` 处理方式。项目地图固定按业务能力组织，不再选择页面或模块模式。实验期只有两种选择：注入 lm-spec 管理指引（已有文件注入标记段，不存在时创建）或不注入（完全不改文件）；不提供沿用、创建整份模板等其他处理方式。init 总会把包内公共技能 `lm-spec` 覆盖写入公共技能目录；该技能不保存项目配置快照，运行时读取当前项目的合并缓存。普通技能安装仍遵守已有文件不覆盖。注入把标记段放在 `AGENTS.md` 文件开头，用户原有内容保留，重复注入不重复追加；已存在文件通过预览合并确认后才改写。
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

初始化或本机 `setup` 需要配置 MCP 时，交互向导先让用户多选 Agent 工具（默认来自宿主清单），再为每个所选工具选择项目级或用户级位置；Copilot 选择用户级时自动展开到当前电脑的默认 profile 和所有已存在 profile，不询问、也不记录本机 profile ID。DSH 用户级配置仍询问 DSH profile。同一缺失 MCP 会按这些目标逐个生成预览并确认写入；没有选择 Agent 工具时跳过配置写入。通用只读探测覆盖宿主清单中的项目与用户级配置；`setup` 按 `.spec/user.yaml` 保存的 `resources.mcpTargets` 定点检查，Copilot 用户级按展开后的全部 profiles 检查。只有检测到服务名，并不代表已经连接或可以调用工具。需要凭据或来源待核实的 MCP 仍需按提示自行配置。

默认直接落盘，加 `--preview` 只预览目标文件与拟写入内容；已配置的服务不重复写入，原文件其余内容（含注释与格式）逐字保留，预览之后文件被改动则拒绝写入。需要凭据、由外部工具接入或来源待核实的服务只输出人工步骤，不生成配置。手工配置 MCP 后运行 `lm-spec setup`，让本机可用清单和执行缓存重新探测。

`skill install` 的来源按顺序确定：给了 `--from` 就只读该本地目录（可指向单个技能目录或技能库根目录），全程不联网；未指定时先按清单 `path` 在 `LM_SPEC_SKILL_SOURCE_DIR` 指向的本地技能库中查找，再浅克隆清单登记的远程来源到系统临时目录取用，用完即删。克隆先试 `url`，不可达时回退 `sshUrl`（部分网络下 HTTPS 不通而 SSH 可用），两者都失败才报错并给出改用 `--from` 的提示。清单未收录该技能时，退回按名字在 `LM_SPEC_SKILL_SOURCE` 与默认来源 `TomorrowLM/lm-skill` 中查找；`bundledSkills` 中的技能直接说明由哪个应用提供，不尝试联网。安装只写目标技能目录，已存在的同名文件一律跳过，默认直接落盘，`--preview` 只预览目标绝对路径、命中来源与文件清单；`--to shared` 的目标在项目工作区之外，预览会明确提示。`lm-spec skill list` 列出两处目录下含 `SKILL.md` 的技能。

探测位置可用环境变量覆盖，便于多机与测试隔离：`LM_SPEC_SHARED_SKILLS` 指定公共技能目录，`LM_SPEC_MCP_CONFIG` 追加一个 MCP 配置文件，`LM_SPEC_AGENTS` 指定另一份宿主清单。

本机资源过滤只发生在 `.spec/.cache/flow/<name>.yaml`：源流程文件保留团队节点定义，`.spec/config.yaml` 的 `flowResources` 记录团队节点资源要求，不代表每台电脑都已安装。`.spec/user.yaml` 中的个人可用清单作为缓存过滤依据；资源缺失时 `doctor` 提示运行 `setup` 补齐本机资源。

`init` 根据本次向导选择生成或更新团队 `.spec/config.yaml`、项目 `.spec/project.yaml`，并把所选流程复制到 `.spec/flows/`；已有同名流程副本、文档模板与公共技能不覆盖。个人 Agent、MCP 目标、安装位置、个人流程选择和本机可用资源写入 `.spec/user.yaml`，个人已有设置保留。选择注入时，`AGENTS.md` 的用户内容保留，lm-spec 管理段按幂等规则维护；选择不注入时完全不改该文件。后续直接编辑团队配置与流程模板；不再提供 `update template/config` 或 `sync-baseline` 双向同步机制。`setup` 只更新本机设置、资源状态和缓存，不回写团队配置。`doctor` 检查配置有效性、团队与个人清单、流程声明的资源及适配器能力，并在 `resources` 字段给出实际查过的位置；本机缺少资源报告 error 级 L06，提示运行 `setup`；`--fix` 未实现。

如果项目已有配置，初始化保留原内容，不静默改动默认流程或资源选择；用户的新选择与已有配置冲突时，报告未应用的内容。非交互场景应由调用方明确提供选择和确认，无法确定时暂停并提示，不把预选项当作已确认。

内置流程随 `lm-spec` 分发，提供通用开发 `standard` 、前端专项 `front-end` 和缺陷修复 `bugfix` 三种模板。向导的流程候选**动态发现**：包内 `assets/flows/*.yaml` 与项目 `.spec/flows/*.yaml` 的并集（标题取 YAML `title`），支持多选，不写死模板名单；选中多个时再选默认流程。技能与 MCP 的推荐项由**所选流程的节点声明**汇总而来（回退改流程后重算），清单其余资源仅作为候选补充。交互终端直接运行 `lm-spec init`，按提示选择 Agent、流程、文档根目录、`AGENTS.md` 是否注入、技能和 MCP；缺失资源可按提示补齐，最后预览并确认初始化。`init` 会把所选内置流程 YAML 复制到 `.spec/flows/`；同名项目流程保留。`AGENTS.md` 只提供注入与不注入两项；资源补齐各自确认并即时应用，取消最后的初始化确认不会撤销已经确认的安装或配置。额外选中的技能和 MCP 写入本机 `user.yaml`；节点级依赖仍以 `.spec/config.yaml` 的 `flowResources` 和流程节点声明为准。非交互参数方式见 §8。

流程 YAML 的占位符直接引用**合并配置树**：整个 YAML 就是变量空间，`{output.root}`、`{output.guide.dir}`、`{agents.default}` 等带点路径按层取值，无需预注册变量；用户改配置后自动跟随。`{project.*}` 读项目 `variables`，`{flow.*}` 读本流程 `variables`（其值先按配置树解析）。项目地图的 README、术语表、能力和场景路径由 `output.guide` 配置直接确定，不维护单独的页面注册表。dispatch 简报的 instructions 同样展开这些路径占位符。

向导采用「有序步骤 + 游标 + 答案缓存」的导航模型，支持撤回到任意已答步骤并改答案。真实终端（stdin 与 stdout 均为 TTY）下自绘单屏界面：顶部常驻「步骤 N/总数 · 标题」进度，屏上只画当前步、不再堆叠历史步骤；`←` 回上一步、`→` 或 Enter 确认前进、`↑↓` 选择、空格切换多选、Esc 取消整个向导。非 TTY（管道、CI、测试）下退回文本行输入，在任意提问处输入 `back` 回上一步、`goto N` 跳到第 N 步、`steps` 查看步骤进度，其余回答方式与文本模式一致。回退会把目标步及其之后的答案级联作废并重问，条件步骤（如仅在「两种流程都要」时出现的默认流程）依当前答案重新判定是否激活。一旦执行到写盘步骤（安装技能、写入 MCP 配置），即置为提交点，此后禁止回退到该步之前并给出提示，已写入的不会自动回滚；最后的初始化预览与确认仍在提交点之后。导航引擎（游标、级联失效、提交闸门、进度渲染）与终端 IO 解耦，按键解析和帧渲染为纯函数，均可脱离终端单测。

团队需要新增或修改节点依赖时，直接编辑项目 `.spec/flows/<flow>.yaml` 的节点声明，并同步编辑 `.spec/config.yaml` 中对应的 `flowResources.<flow>.nodes.<node>` 团队资源映射。`flowResources` 保存团队默认资源要求；流程 YAML 保留节点运行指令和声明。修改完成后运行 `lm-spec setup` 重建本机缓存；该命令不在两份团队文件间自动覆盖或同步内容，也不创建 `.spec/sync-baseline.json`。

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
│   ├── guide-preview.json           # guide preview 与 apply 之间的待确认状态
│   ├── flows/                       # 项目定制的同名流程；init 剔除缺失资源时也写在这里
│   └── templates/                   # 项目定制模板；init 按所选流程的 requiredTemplates 复制
└── docs/                            # 文档根目录，可配置
    ├── guide/                       # 项目业务与代码地图
    │   ├── README.md                # 项目概览与能力地图
    │   ├── glossary.md              # 跨能力共享术语
    │   ├── capabilities/            # 按能力拆分
    │   └── scenarios/               # 跨能力端到端场景
    └── design/
        └── <日期>-<需求>-design/
            ├── index.md
            ├── tasks.json
            ├── tasks/               # 创建任务时生成的任务说明
            ├── results/
            ├── assets/
            └── evidence/
```

### 4.4 项目地图与需求文档

| 位置 | 回答的问题 | 更新时机 |
| --- | --- | --- |
| 项目地图（默认示例 `docs/guide/`） | 项目有哪些业务/技术能力、关键状态和代码入口 | 需求验收后，经确认同步 |
| 需求文档目录（默认示例 `docs/design/`） | 这次需求为什么做、怎么设计、怎么执行、怎么验收 | 需求进行中持续写入 |

需求目录内部遵循**单一事实源**：范围、总体方案和验收标准放在 `index.md`；任务要求放在 `tasks/`，调度和状态保存在 `tasks.json`；原始证据在 `evidence/`；`results/<taskId>.md` 写结论与指针。项目地图用于帮助开发者或 Agent 快速理解业务规则、状态流转和代码位置，不与某一次需求的过程文档混用。

项目地图统一采用业务能力划分，不按前端页面目录或源码模块机械生成：

| 文件 | 内容 |
| --- | --- |
| `guide/README.md` | 项目概览、能力摘要、主要代码入口及能力/设计文档链接 |
| `guide/glossary.md` | 多个能力共用且容易混淆的术语与状态定义 |
| `guide/capabilities/<name>.md` | 单项能力的职责、参与者、场景、业务规则和代码入口 |
| `guide/scenarios/<name>.md` | 需要串联多个能力的端到端业务场景 |

能力和场景文档按实际需要添加业务流程图、状态机图或时序图：流程图说明业务步骤和分支，状态机说明对象状态及转换条件，时序图说明参与者或系统间的调用顺序。图不强制重复；简单场景用表格即可。目标文件由 `.spec/project.yaml` 的 `output.guide` 配置决定，写入经 `guide preview` 展示差异、用户确认后由 `guide apply` 完成。文档目标不再由 `page`/`module` 模式推导，也不维护 `pages.yaml` 页面注册表。

## 5. 配置模型

### 5.1 配置分层与覆盖优先级

配置拆成团队默认、项目公共变量和本机状态三份。`.spec/config.yaml` 与 `.spec/project.yaml` 提交到仓库；`.spec/user.yaml` 由每台电脑分别维护并加入 `.gitignore`。

| 文件 | 记录内容 |
| --- | --- |
| `.spec/config.yaml` | 团队默认启用流程、默认流程、推荐 Agent、项目资源要求、节点资源映射 |
| `.spec/project.yaml` | 项目输出根目录、guide/design 路径与命名、文档模板目录、公共变量 |
| `.spec/user.yaml` | 本机 Agent 及其偏好、个人启用流程、技能安装位置、MCP 接入模式和目标、本机实际可用资源 |

有效配置按 `.spec/config.yaml` → `.spec/project.yaml` → `.spec/user.yaml` 合并；对象递归合并，数组与标量整体替换。升级时，旧 `config.yaml` 的输出配置、旧 `.spec/variables.yaml` 和当前 `.spec/project.yaml` 按此顺序合并，当前项目文件优先；成功写入规范化的 `project.yaml` 后删除旧文件。原始 `.spec/flows/<name>.yaml` 按项目版本优先于包内同名流程；文档模板按项目同 ID 文件优先于包内版本。

`lm-spec setup` 只准备本机环境，不写团队配置。它允许用户重新选择多个 Agent、技能安装位置、MCP 接入方式与目标，然后按团队配置和本机启用流程的节点依赖安装、迁移或检查资源。`user.yaml` 记录这台电脑实际存在的技能和 MCP，因此每个人的缓存可以不同。目标 Agent 已有同名 MCP 时保留；本机其他 Agent 有同名配置时，CLI 尝试安全迁移并保留源文件；迁移格式不支持时提示处理，不将其标为本机可用。Copilot 用户级目标会展开到本机已存在的 VS Code profiles。

`lm-spec change user` 更新本机 `user.yaml` 的流程和 Agent 选择，不改团队 `config.yaml`，随后按个人流程重建资源清单与缓存。`lm-spec change global` 更新团队 `config.yaml` 的默认流程、资源需求与推荐 Agent；对内置流程会复制模板到 `.spec/flows/` 供团队定制，已存在的项目模板不会覆盖。团队切换完成后，当前机器按本机有效配置执行 setup。已有 `user.yaml` 中明确设置的 Agent 和流程覆盖会保留；没有本机 Agent 选择的新成员运行 `setup` 时，先用 `agents.recommended` 作为默认选择，仍可在本机覆盖。`agents.recommended` 只表示团队建议，不是强制启用的宿主。

```yaml
# .spec/config.yaml（团队共享）
version: 2
flows: { enabled: [standard, front-end], default: standard }
agents: { recommended: copilot }
resources:
  skills: [brainstorming]
  mcps: [lm-swagger]
flowResources:
  front-end:
    nodes:
      p2-document:
        skills: [api-contract]
        mcp: [lm-swagger]

# .spec/project.yaml（项目共享）
version: 1
variables: { projectLabel: sample }
output:
  root: docs
  guide:
    dir: guide
    readme: README.md
    glossary: glossary.md
    capability: "capabilities/{capability}.md"
    scenario: "scenarios/{scenario}.md"
  design: { dir: design, folder: "{date}-{slug}-design" }
templates: { dir: .spec/templates }

# .spec/user.yaml（个人本机）
version: 2
agents:
  enabled: [copilot, codex]
  default: copilot
flows: { enabled: [standard], default: standard }
resources:
  skills: [brainstorming]
  mcps: [lm-swagger]
  skillInstall: shared
  mcpMode: local
  mcpTargets: [{ agent: copilot, scope: shared }]
```

### 5.1.1 合并缓存 `.spec/.cache`

Agent 不自己合并两层配置，也不按原始流程推断可用资源；CLI 负责生成合并结果缓存：

- `.spec/.cache/config.yaml`：合并 `config.yaml`、`project.yaml` 和 `user.yaml` 后的完整生效配置。
- `.spec/.cache/flow/<name>.yaml`：每个本机启用流程的执行模板，按个人 `resources.skills/mcps` 过滤节点 `resources.items`。setup 将本机实际可用清单写进 user 层，因此缺失资源不会进入该电脑的执行模板；团队源流程与共享配置不变。停用流程的缓存文件会被清理。

缓存生成时会将 `outputs[].file` 中的配置引用展开为当前项目的有效路径。例如源模板写 `{output.root}/{output.design.dir}/{output.design.folder}/{output.design.entry}`，配置为 `docs`、`design`、`{date}-{slug}-design` 和 `index.md`，缓存流程会得到 `docs/design/{date}-{slug}-design/index.md`。只有日期、需求标识、任务编号等运行期值会保留到需求或任务创建后展开；输出声明不使用 `{designDir}` 这类 CLI 运行期别名。

缓存在 `init`、`setup`、`change user`、`change global` 和 `upgrade` 成功后重建。缓存由 CLI 覆盖生成，不手工编辑、不进 Git；lm-spec 技能指导 Agent 优先读这两个缓存文件。

例如：项目启用 `standard` 或 `front-end` 时，分别使用 [standard.yaml](./assets/flows/standard.yaml) 或 [front-end.yaml](./assets/flows/front-end.yaml) 作为内置模板；如果项目存在同名 `.spec/flows/*.yaml`，则选用项目版本。配置解析优先读项目 `.spec/flows/`，缺失时回退包内同名模板；`change global` 选择内置流程时会复制一份到项目目录，便于团队定制；`change user` 只更改个人启用清单。

### 5.2 `config.yaml`

团队公共配置描述默认启用的流程、推荐 Agent 和资源要求，不保存个人实际选择或项目文档输出位置。

```yaml
version: 2
flows:
  enabled: [standard]
  default: standard # 必须包含在 enabled 中
resources:
  skills: [brainstorming, api-contract]
  mcps: [lm-swagger]
flowResources:
  front-end:
    nodes:
      p2-document:
        skills: [api-contract]
        mcp: [lm-swagger]
```

实际 Agent 选择和宿主参数从 `.spec/user.yaml` 的 `agents` 读取；团队推荐值来自 `.spec/config.yaml` 的 `agents.recommended`，仅在本机尚未选择时作为 setup 默认项。`assets/agents.yaml` 负责宿主 MCP 配置文件格式和位置。派发执行者优先级为 `--agent` 显式指定 > 当前宿主探测 > 任务 `execution.agent` > user.yaml 默认 Agent。Copilot 与 DSH 的运行参数只保存在本机，不随团队配置提交。

### 5.2.1 `project.yaml`

项目共享变量和文件路径配置单独保存在 `.spec/project.yaml`，用于决定文档根目录、项目地图位置、需求目录命名及项目模板目录。该文件进 Git，所有成员按相同路径约定工作；流程切换不会改写它。

`variables` 只放项目自定义变量；`output` 与 `templates` 是同级顶层字段，不要把整份项目配置再次放进 `variables`。`upgrade` 会把旧文件中的重复层压平，删除已废弃的 `output.design.specDir`，写入 `.spec/project.yaml` 后移除 `.spec/variables.yaml`。

```yaml
version: 1
variables:
  projectLabel: example-project
output:
  root: docs
  guide:
    dir: guide
    readme: README.md
    glossary: glossary.md
    capability: "capabilities/{capability}.md"
    scenario: "scenarios/{scenario}.md"
  design:
    dir: design
    folder: "{date}-{slug}-design"
    entry: index.md
    tasksDir: tasks
    ledger: tasks.json
    results: "results/{taskId}.md"
    evidence: "evidence/{nodeId}.md"
templates:
  dir: .spec/templates
```

`output.root` 是生成项目文档的统一根目录；`guide.dir` 和 `design.dir` 相对该根目录。`guide.readme`、`guide.glossary`、`guide.capability`、`guide.scenario` 分别配置地图入口、共享术语、单能力说明和跨能力场景的文件名或命名格式。流程通过 `{output.root}/{output.guide.dir}/{output.guide.readme}` 等配置路径定位输出。所有路径都经工作区内校验（含符号链接逃逸检查），越界即报错；`output.design.folder` 必须是单个目录名。旧项目运行 `lm-spec upgrade` 后，旧 `features` 与 `output.features` 字段会从生效配置中移除，不再用于生成页面/模块文档。

支持在项目配置和流程文件中定义公共变量，`{project.x}` 与 `{flow.x}` 的解析已实现（加载流程时替换，未定义变量直接报错，不支持嵌套引用）：

```yaml
# .spec/project.yaml：供项目中多个流程使用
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

`{project.projectLabel}` 显式引用项目变量，`{flow.planName}` 显式引用当前流程变量；同名变量按前缀区分，不互相覆盖。`{output.root}` 引用统一文档根目录。项目及流程变量用于路径等单个值的引用；首版不设计通过公共变量复用技能或 MCP 列表。所引用的变量未定义时应提示名称并停止相关解析，不生成或同步错误结果。变量中不保存 MCP 密钥或令牌。

YAML 自带锚点和别名，可复用同一 YAML 文件内的内容；这里的跨配置变量替换由 `lm-spec` 实现，并非 YAML 自带功能。支持的数据类型、嵌套引用和循环依赖的处理仍待详细设计。

流程模板里的文件地址统一放在 `outputs[].file`，路径由 `output` 配置字段组成，例如 `{output.root}/{output.design.dir}/{output.design.folder}/{output.design.entry}` 或 `{output.root}/{output.guide.dir}/{output.guide.readme}`。生成 `.spec/.cache/flow` 时，CLI 会把这些字段展开为当前项目的有效路径；`{date}`、`{slug}`、`{taskId}`、`{nodeId}` 等只有需求或任务确定后才能得出的值会保留到执行时展开。输出声明不得使用 CLI 运行期路径别名。

运行期变量包括：`{date}`、`{slug}`、`{taskId}`、`{nodeId}`、`{attempt}`。指令文本可使用 `{designDir}`、`{entryFile}`、`{tasksDir}`、`{nodeEvidence}` 等 CLI 运行期变量；它们由当前需求上下文生成，不用于 `outputs[].file`。输出文件名、目录和根路径均从 `output` 配置字段取得。未定义的运行期占位符会报错，不静默保留字面量。

需要贴近 OpenSpec 布局时，可将 `output.root` 设为 `openspec`、`output.design.dir` 设为 `changes`、`output.design.folder` 设为 `{slug}` 并启用归档配置；项目地图也会相对于同一根目录组织。

### 5.3 流程 YAML

流程文件使用 `version: 2`；节点开始交互、执行中用户意图以及任务动作和节点流转统一声明在 `lifecycle.start.interactions`、`lifecycle.userIntents`、`lifecycle.routing`。`task.register` 登记任务，`task.dispatch` 声明派发策略，`task.rework` 和 `task.create` 处理编码期间的改动；节点状态流转使用 `node.*` action。固定 action ID 集中在 `src/actions/registry.ts`，任务业务仍由 task 领域处理。旧式平铺节点字段不再加载。按依赖进入节点；用 `lm-spec node prompt --next` 取得唯一可处理节点的输入卡。编辑项目源模板后运行 `lm-spec setup` 重建缓存。升级内置模板前请先备份团队定制，检查 `lm-spec upgrade --preview`。已有需求应沿用创建时的节点图，切换结构之前先完成或另行迁移在途需求。

| 配置 | 运行含义 |
| --- | --- |
| `type` | `agent` 执行阶段工作；`code-check` 独立审查代码并把结论交回主会话，修复回到对应编码节点，不要求文件产出；`human` 收集用户决策，拒绝后结束当前需求流程；`action` 执行注册操作。目前注册 `guide.sync` |
| `dependsOn`、`references` | `dependsOn` 控制节点先后；对应上游产物在输入卡中作为按需参考。`references` 补充其他参考产物，同样不要求逐项阅读 |
| `execution` | `agent` 与 `code-check` 节点使用 `inline` 或 `subagent`。编码任务的执行方式由 `task.dispatch` route 的 `input` 配置，并可逐任务覆盖 |
| `lifecycle.start.interactions` | 节点开始时按序收集选择或补充信息，支持 select、multiSelect、confirm、text、textarea、number、file。file 的值为路径文本，动态任务列表用 `source: ledger.tasks` |
| `task.register` | 规划节点登记任务，必须声明可追踪的 route `id`；`input.targetNode` 指向下游编码节点，省略时由本节点执行 |
| `lifecycle.completion` | `user-explicit` 要求 Agent 等用户明确要求完成或进入下一步后再结束节点；`all-tasks-reviewed` 由所有归属任务的审查状态推导完成 |
| `lifecycle.userIntents` | 用自然语言 `trigger` 描述执行中何时处理请求，并用 `interactions` 声明需要补充的字段；`user-intent` route 依据回答选择 task action |
| `resources` | `choose` 选择、`all` 按条件使用、`none` 禁用。按 `items` 顺序混排 skill、mcp、tool。必需项缺失时需调整选择或补齐资源 |
| `instructions`、`outputs` | 执行边界与产物。`template` 使用完整模板 ID，`file` 由配置和运行时标识共同解析 |
| `lifecycle.routing` | 集中声明节点状态和任务事件流转。节点结果用 `when` / `then.action`；任务事件用 `on` / `when` / `then.action` |

所有流转条件集中在 `lifecycle.routing`。普通节点路由用 `when` / `then.action`，动作是 `node.complete`、`node.retry`、`node.rework`、`node.pause`。任务事件路由使用带来源 `id` 的 `on` 指定 `task-ready` 或 `user-intent`，再用 `when` 匹配交互答案；任务动作固定为 `task.register`、`task.dispatch`、`task.rework`、`task.create`。`task-ready` 的 ID 必须引用对应 `task.register` route ID；`user-intent` 的 ID 必须引用同节点 `lifecycle.userIntents[].id`。任务记录将登记来源保存为 `sourceRouteId`，供 `task list`、`task show` 与派发输出追踪。编译器会把事件规则从节点结果流转中分离，避免将任务动作误当成节点状态动作。

```yaml
lifecycle:
  start:
    interactions:
      - id: defaultExecution
        type: select
        label: 默认任务执行方式
        options: [{ value: inline, label: 当前主 Agent }, { value: subagent, label: 子代理 }]
  completion: { mode: all-tasks-reviewed }
  userIntents:
    - id: task-change
      trigger: 用户在编码期间提出修改要求，且可能需要返工或增加任务时触发。
      interactions:
        - id: changeKind
          type: select
          label: 这次改动如何处理？
          required: true
          options: [{ value: rework, label: 返工已有任务 }, { value: addition, label: 新增功能或任务 }]
        - id: taskIds
          type: multiSelect
          label: 选择需要返工的任务
          source: ledger.tasks
          required: true
          when: { answers.changeKind: rework }
  routing:
    - id: implementation-task-registration
      trigger: 用户确认任务方案后登记实现任务。
      then: { action: task.register }
    - on: { event: task-ready, id: implementation-task-registration }
      then:
        action: task.dispatch
        input: { selection: per-task, default: answers.defaultExecution, allowed: [inline, subagent] }
    - on: { event: user-intent, id: task-change }
      when: { answers.changeKind: rework }
      then: { action: task.rework, input: { taskIds: answers.taskIds } }
    - on: { event: user-intent, id: task-change }
      when: { answers.changeKind: addition }
      then: { action: task.create, input: { brief: answers.taskBrief } }
```

`task-ready` 在调度器报告有可执行 task 时触发。用户请求只在 `userIntents` 的文字 `trigger` 描述的情况出现时触发，按 `interactions` 收集缺少的答案，再由同一份 `routing` 选择任务动作。适配器能表达这些字段时使用原生提问 UI，否则用一条语言提示兜底。对应 CLI 命令、主会话和子代理分工、任务文档更新顺序及返工安全点由公共 `lm-spec` 技能说明；流程模板的 `instructions` 保留节点业务目标和验收条件。

`when` 对多个键取交集，单个键的候选数组表示任选其一。支持 `answers.<字段>`、`result.status`、`nodes.<上游ID>.answers.<字段>`、`config.<路径>` 和 `output.<路径>`。配置条件只比较标量。下例只在选择自动或混合验收时要求浏览器技能。

```yaml
- id: verify
  name: 回归验证
  type: agent
  lifecycle:
    start:
      interactions:
        - id: validationMode
          type: select
          label: 请选择验收方式
          options:
            - { value: automatic, label: 自动 }
            - { value: manual, label: 人工 }
            - { value: mixed, label: 混合 }
    routing:
      - when: { result.status: passed }
        then: { action: node.complete }
      - when: { result.status: [failed, blocked] }
        then: { action: node.pause }
  resources:
    mode: all
    items:
      - type: skill
        name: browser-verification
        required: true
        when:
          answers.validationMode: [automatic, mixed]
  instructions: 按选择执行并记录验证证据。
```

交互答案可分次提交，改变选择会清除失效答案。`answers.resources` 使用 `skill:名称`、`mcp:名称`、`tool:名称` 或独占的 `all`、`none`。检查器只接收本次需求实际改动且仍存在的文件路径。排除无关改动和删除项，无法限定范围时记录未验证。不得用全仓 lint、类型检查或构建替代。`.cache/flow` 只包含可用资源，缺失诊断以 `node prompt` 为准。MCP 服务名登记不代表已连通。

### 5.3.1 内置流程示例

| 流程 | 阶段与门禁 |
| --- | --- |
| standard | 调研及确认 → 方案及确认 → implementation 登记与执行 → 审查 → 验证 → 验收确认 → 地图预览确认与写入 → 交付摘要与确认 |
| front-end | P1 需求与确认 → P2 技术摘要、确认、文档 → P3 规划 → P4 执行 → P5 审查、验证、确认 → P6 地图确认、写入、交付 |
| bugfix | 缺陷登记及确认 → 修复拆分 → 修复执行 → 审查 → 回归 → 验收与交付确认。详细证据写回各自 Bug 文档 |

前端 P4 的合流风险随每批任务审查。P5 由主会话组织审查，再选择验收方式。验证依据与审查结论分开存放，按 output.design.evidence 中的节点 ID 生成路径。审查可报告 passed、failed、blocked；验证还可报告 partial，其下游必须为 human。

普通阶段无显式节点结果 route 时默认完成，显式失败或阻塞会停止推进。节点结果 route 与任务事件 route 都放在 `lifecycle.routing`，使用各自固定动作集合并由运行时区分。任务请求如何收集、暂存、应用、创建平铺 task 和安全续接由公共技能说明；模板只声明触发场景、交互字段和任务动作。`lifecycle.completion: user-explicit` 会要求 Agent 等用户明确要求完成当前节点或进入下一步后再结束；它是执行指引，CLI 不会从自然语言独立验证授权。`all-tasks-reviewed` 则由 CLI 根据节点下所有任务的审查状态推导完成。

### 5.4 MCP 前置机制

MCP 的「声明」与「获取」分离：

```text
流程 YAML 声明需要的 MCP 与工具
  → init / setup / doctor 读 Agent 配置核对服务名是否存在
    → setup 按团队清单补配置，探测结果写入 user.yaml
      → 本机可用清单过滤生成执行缓存
        → CLI 在派发时按交互结果生成实际使用的资源清单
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
| `guide/README` | 项目地图入口与能力索引 | 两个内置流程的项目地图输出 |
| `guide/glossary` | 跨能力共享术语模板 | `lm-spec template guide/glossary` |
| `guide/capability` | 单能力业务与代码说明模板 | `lm-spec template guide/capability` |
| `guide/scenario` | 跨能力端到端场景模板 | `lm-spec template guide/scenario` |
| `standard/rework` | 通用流程的返工要求片段 | 追加到原 task 文档的返工记录 |
| `standard/delivery` | 通用流程的交付摘要 | `standard.yaml` 的收尾输出 |
| `standard/evidence` | 通用流程的节点验收证据 | `standard.yaml` 的 `outputs[].template` |
| `front-end/feature-design` | 前端需求与重点技术实现方案骨架 | `front-end.yaml` 的 p2 与 p3 文档输出 |
| `front-end/task-result` | 前端编码 task 的实现与验证结果 | `front-end.yaml` 的 p4 编码 task 输出 |
| `front-end/evidence` | 前端流程的节点验收证据 | `front-end.yaml` 的 `outputs[].template` |
| `front-end/rework` | 前端流程的返工要求片段 | 追加到原 task 文档的返工记录 |

流程模板彼此独立；相同用途的流程模板（如 `evidence`、`rework`）可以各自演进。项目地图使用 `guide/*` 通用模板，与具体研发流程解耦。项目模板默认从 `.spec/templates/<模板 ID>.md` 查找，`config.yaml` 的 `templates.dir` 可整体改写该根目录；项目同 ID 文件优先于包内模板，不会回退到其他流程。

`outputs[].template` 写的是完整模板 ID，不会按当前流程名称猜测模板。模板 ID 对应 `assets/templates/<flow>/<name>.md`，项目覆盖文件对应 `templates.dir/<flow>/<name>.md`（默认 `.spec/templates/<flow>/<name>.md`）。解析只匹配完整 ID：先项目同 ID 文件，再包内同 ID 文件；不会回退到全局或另一个流程的模板。两处都没有时，简报标明模板缺失并保留节点说明的执行方式。

`lm-spec template` 列出内置模板和项目模板目录中的自定义模板；可用 `lm-spec template front-end/feature-design` 查看前端功能文档骨架。`init --templates copy` 只复制本次选中流程引用的模板（包括该流程的返工内容片段）；已存在文件不会覆盖。选择 `--templates skip` 时不复制，仍可使用包内版本。

生效方式分三类：

1. **节点产出**：`dispatch` 按节点声明的完整模板 ID 读取骨架，把套用了变量的内容写进任务简报「产出文档骨架」一节；简报同时报告模板来源与未替换的占位符。
2. **任务返工**：主 Agent 使用 `<flow>/rework` 模板内容，在原 `tasks/<taskId>.md` 中追加返工记录；不创建独立返工文件。
3. **按需取用**：证据等模板不由命令自动生成；项目地图模板可通过完整 ID（如 `guide/capability`）运行 `lm-spec template <模板ID> [--var k=v,...] [--json]` 查看或取得骨架。

渲染只替换已知变量（`title`、`designId`、`flow`、`nodeId`、`nodeName`、`taskId`、`taskTitle`、`attempt`、`resultFile`、`nextResultFile`、`reviewNote`、`designDir`、`date` 及项目变量），未知占位符原样保留并在输出中列出名称，避免静默留空。

## 6. 需求研发流程

### 6.1 需求研发总体流程

以下展示前端研发路径。具体节点以项目生效模板为准，主 Agent 根据 CLI 返回的 nextActions 选择下一条命令。编码任务返工、会话暂停与接手，以及独立新任务的交互见 §7.2。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Main as 主 Agent
    participant CLI as lm-spec CLI
    participant Ledger as tasks.json
    participant Docs as index.md 与 tasks/taskId.md
    participant Adapter as Agent 适配器
    participant Child as 子代理会话

    Main->>CLI: 创建并登记 task
    CLI->>Docs: 写入 tasks/taskId.md
    CLI->>Ledger: 记录 task 与执行计划
    Main->>Adapter: 按执行方式派发
    Adapter->>Child: 执行 task
    Child->>CLI: task submit（runId）
    CLI->>Ledger: 保存结果与 runtime
    Main->>CLI: review task
    alt 审查通过
        CLI->>Ledger: 标记 reviewed
        Note over Main,Ledger: 所有 task reviewed 且没有待处理请求后，主 Agent 才继续下游节点
    else 需要返工
        Main->>Docs: 在原 task 文件追加返工记录
        Main->>CLI: 登记返工版本并检查会话状态
        Note over Main,Child: 通知、检查点轮询和中断后接手见 §7.2
    end
```

P5 验收选择「补充验证」时，只返回验证节点；用户要求修订既有 task 时，在该 task 文件追加返工记录。用户提出独立新工作时，先更新 `index.md`，再创建新任务文档和账本 task。任务返工与新任务都由主 Agent 统一登记和派发，具体会话交互见 §7.2。

### 6.2 分级路径

| 判定 | 典型场景 | 流程要求 |
| --- | --- | --- |
| 完整 | 新增接口、表结构、状态机、权限、核心路由或交互模型 | 全部节点与确认，任务绑定规格，保留验收证据 |
| 轻量 | 不改契约的 Bug 修复、文案样式微调、性能优化、内部重构 | 合并需求与方案确认，精简记录，保留目标、改动范围与验证依据 |

判定在 `lm-spec task start` 时完成并写入账本：`--level full|lightweight` 显式指定优先；否则用需求标题与说明文本匹配 `classify.full` 的关键词，命中即完整路径，未命中取 `classify.default`（缺省按完整处理）。`classify.full` 支持两种写法——字符串按名称匹配，映射项 `{ name, keywords: [...] }` 便于中英文与项目术语并存。判定结果与依据写进 `index.md`，边界不清时按完整路径处理并在方案阶段说明。

### 6.3 确认节奏

1. 需要人决定的内容仍然要确认：需求边界、技术方案、项目地图变更、推送或发布等不可逆动作。
2. 可以合并的确认合并成一次：轻量路径下需求、方案、拆分与执行方式一起评审。
3. 能从源码、既有文档或已确认结论得到的事实，不反问用户。
4. 需求范围或已确认方案发生实质变化时，回到对应阶段重新确认，不按旧计划继续执行。

轻量路径的合并方式：`task start` 把 `classify.lightweight.mergeApprovals` 中的确认点记为 `mergedApprovals`，并把它们及其祖先节点记为 `mergeWindow`。窗口内的节点在建任务与派发时跳过组内确认点，因此需求、方案、计划可以连续产出；等到组内所有确认点的非依赖产物就绪，这些确认点一起转为 `waiting`，`next` 只给一条 `lm-spec task confirm a,b`。窗口外的节点（例如实现任务）仍要求确认点 `confirmed`，HARD-GATE 不因合并而放宽。`reject` 一次只能拒绝一个确认点。

### 6.4 项目地图同步

验收通过后按流程 `guide.sync` 节点同步项目地图：

1. 根据本次需求的结果更新受影响的能力、术语或场景文档。
2. 使用 `lm-spec guide preview --target <相对 guide 目录路径> --content "..."` 展示差异；得到用户确认后先记录地图确认节点，再运行 `lm-spec guide apply --design <需求标识>`。
3. 未经确认不改项目地图；README 只保留能力摘要、代码入口和链接，并在相关能力条目中关联设计文档。
4. 最后应用流程 `guide.sync` 节点声明的 README 输出。CLI 记录实际目标到 `appliedTargets` 并推进节点；其他 guide 文件已写入也不会单独推进流程。

没有需求上下文（例如单独维护项目地图）时只写文件；有需求上下文时必须先通过地图确认。写入目标与节点输出不匹配时，在 `note` 中说明，流程状态不变化。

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
    "sourceRouteId": "implementation-task-registration",
    "title": "实现订单导出",
    "task": "docs/design/2026-12-06-order-export-design/tasks/task-0001.md",
    "resultFile": "docs/design/2026-12-06-order-export-design/results/task-0001.md",
    "dependsOn": [],
    "writeScope": ["src/export"],
    "execution": { "mode": "subagent", "agent": "auto", "parallel": true },
    "status": "rework_requested",
    "currentRework": "rework-1",
    "reworks": [{ "id": "rework-1", "status": "requested" }],
    "runtimes": [
      { "id": "run-1", "agent": "dsh", "sessionRef": { "kind": "dsh-headless", "sessionId": "旧会话" }, "status": "interrupted" },
      { "id": "run-2", "agent": "dsh", "sessionRef": { "kind": "dsh-headless", "sessionId": "新会话" }, "reworkId": "rework-1", "status": "running" }
    ]
  }]
}
```

`sourceRouteId` 指向生成任务的 `task.register` route ID，可沿账本、CLI 任务详情及派发结果追踪登记来源。`dependsOn` 要求前置任务已审查通过；两个任务均声明 `parallel: true` 且 `writeScope` 不重叠时才允许同时运行。`execution` 为计划，`runtimes` 记录每次实际执行；返工内容追加在原 `tasks/<taskId>.md`，账本中的 `reworks` 只保留返工标识和状态，`runtimes[].reworkId` 关联对应执行，`currentRework` 指向当前返工。新任务提交必须提供派发返回的 `--run-id`；旧账本的 `iterations` 保留兼容读取。CLI 不自动推导任务拆分或主动批量派发。

用户提出的返工或新增需求不放入 `tasks.json` 的独立顶层请求数组。请求暂存在 `.spec/.cache/task-requests/<designId>/<requestId>.json`；CLI 记录请求来源、目标编码节点和暂存时 `index.md` 的哈希。`flow wait` 会在发现待处理请求时返回 `request_received`，`task request list` 可查看请求。P5 用户选择 `rework` 并提交 `node input` 时，CLI 自动暂存请求并把流程回退到编码节点；编码阶段则由 `lifecycle.userIntents.trigger` 描述何时处理用户改动，Agent 根据原话判断类别和目标，再用 `task request add` 暂存，子代理需附原 `taskId` 和 `runId`。

目标数据关系示意：

```json
{
  "tasks": [
    {
      "id": "task-0001",
      "nodeId": "p4-implement",
      "title": "实现已有功能",
      "task": "docs/design/example/tasks/task-0001.md",
      "execution": { "mode": "subagent", "agent": "auto", "parallel": false },
      "status": "running"
    },
    {
      "id": "task-0002",
      "nodeId": "p4-implement",
      "title": "按用户反馈增加登录历史查询",
      "task": "docs/design/example/tasks/task-0002.md",
      "resultFile": "docs/design/example/results/task-0002.md",
      "dependsOn": ["task-0001"],
      "writeScope": ["src/auth/login-history"],
      "execution": { "mode": "subagent", "agent": "auto", "parallel": false },
      "status": "pending",
      "origin": {
        "kind": "user-rework",
        "requestId": "request-example",
        "reportedFrom": { "kind": "subagent", "taskId": "task-0001", "runId": "run-example" },
        "designFile": "docs/design/example/index.md"
      },
      "reworks": [],
      "runtimes": []
    }
  ]
}
```

新 task 放在已有 task 后面追加，保持稳定 ID 和登记顺序。数组位置不决定执行先后；实际依赖由 `dependsOn` 表达，是否可并行由 `execution.parallel` 与 `writeScope` 校验。`origin.reportedFrom` 只记录请求来自哪个会话，不自动构成依赖：若返工必须等原 task 完成并通过 review，主 Agent 才把原 task 写入 `dependsOn`；若新需求独立，则不添加该依赖。

如果用户的新要求取代了正在执行的 task，主 Agent 必须先处理并核实原执行状态，再决定何时派发新 task；不能只靠数组顺序避免两项工作同时修改。当前 adapter 未提供统一取消能力，CLI 不会声称已停止原 task；停止、旧结果失效和替代关系仍需后续完善。

#### 节点与任务的关系

`node` 表示流程阶段或门禁。`task` 仅表示编码任务，通过 `nodeId` 关联规划节点指定的执行节点。普通 agent 交付产物后提交结论，human 收集用户决定，guide.sync 在用户确认并实际写入后推进。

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

例如，列表 task 已 `reviewed`，详情 task 仍为 `running`，则编码节点为 `running`。`completed` 表示 task 结果已提交；所属 task 全部达到 `reviewed` 才能使编码节点达到 `reviewed`。普通阶段节点由 `node complete` 在校验 outputs 文件存在且非空后记为 `completed`。确认节点使用 `waiting`、`confirmed` 或 `rejected` 等门禁状态，不创建编码 task；`action: guide.sync` 通过确认写入项目地图推进。

#### 修改范围和并行

`writeScope` 是任务计划修改的项目内文件或目录，相对于项目根目录。它帮助调度器比较正在运行的任务是否会修改同一范围，不是文件系统权限。

```json
[
  { "id": "task-list", "writeScope": ["src/pages/users/list"], "execution": { "mode": "subagent", "agent": "auto", "parallel": true } },
  { "id": "task-detail", "writeScope": ["src/pages/users/detail"], "execution": { "mode": "subagent", "agent": "auto", "parallel": true } }
]
```

派发前，CLI 检查前置任务已 `reviewed`，并要求与正在运行的任务都显式允许并行、均声明修改范围，且文件或目录路径不相同也不存在父子包含关系。例如 `src/pages/users` 包含 `src/pages/users/list`，两者不可同时派发。范围使用明确路径，不支持通配符；共享接口、数据库或其他非文件资源也需在任务拆分时人工识别。执行者需要遵守任务说明，范围需要扩大时先调整任务安排。CLI 当前不会自动批量派发任务。

### 7.2 任务状态与返工交互

| 状态 | 判定依据 |
| --- | --- |
| `pending` | 任务已创建，尚未派发 |
| `running` | 已发起执行并记录执行标识；不代表宿主一定能实时观测 Agent 进度 |
| `blocked` | 缺少权限、信息、前置结果或执行环境，无法继续 |
| `completed` | 结构化结论自报成功，且结果文件真实存在、内容非空 |
| `failed` | 启动失败、执行器明确报错，或任务自报失败 |
| `rework_requested` | 主 Agent 判定已有 task 需要修订；独立新需求另建 task |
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
4. 返工保留原任务 ID；要求正文追加到对应任务文件，`reworks` 只保留返工标识与状态，通过 `runtimes[].reworkId` 关联实际运行。任务文件和账本均不维护独立的返工目录。
5. 结论格式不合法、自报成功但摘要为空、或结果文件缺失时，一律不进入 `completed`，而是转 `blocked` 并记录具体原因。

#### 返工流程与子任务会话

返工入口由编码节点的 `lifecycle.userIntents.trigger` 声明，不新增 human 节点或固定分类问卷。Agent 根据用户原话、设计文档和任务记录判断已有 task 返工、新增任务或范围调整；只有会影响处理方式的关键信息不明确时才追问。请求不写入节点开始输入，也不推进节点。修订已有 task 保持原 `taskId`；独立的新工作才创建新 `taskId`。主 Agent 负责更新共享文档、应用请求和决定派发；子代理可以暂存请求，但不自行改写共享任务文档或账本。

```mermaid
flowchart TD
    Start["用户提出编码改动"] --> Source{"由谁接收？"}
    Source -->|主会话| Interaction["按需读取当前节点 lifecycle.userIntents"]
    Source -->|子代理会话| Interaction
    Interaction --> Clear{"从用户原话和上下文能确定影响吗？"}
    Clear -->|否| Ask["只追问缺少的关键信息"]
    Clear -->|是| Kind{"Agent 判断请求类别和目标"}
    Ask --> Kind
    Kind -->|已有 task 返工| StageRework["task request add<br/>每个目标 task 一条请求"]
    Kind -->|新增或范围调整| StageNew["task request add<br/>记录用户原始请求"]
    StageRework --> SourceCheck{"主会话还是子代理？"}
    StageNew --> SourceCheck
    SourceCheck -->|子代理| Notify["记录 source task / runId<br/>主 Agent 从 task request list / flow wait 获取"]
    SourceCheck -->|主会话| Main["主 Agent 处理请求"]
    Notify --> Main

    Main --> Kind2{"CLI 请求类别？"}
    Kind2 -->|user-rework| Existing["review: task review --rework<br/>用户要求: request apply"]
    Existing --> Append["tasks/{taskId}.md<br/>追加返工要求 R1、R2……"]
    Append --> Ledger["tasks.json 保留 taskId<br/>更新 rework 状态与关联"]
    Ledger --> Reach{"会话状态可核实？"}
    Reach -->|运行中| Checkpoint["子代理在安全点运行<br/>task checkpoint --run-id"]
    Checkpoint -->|记录暂停并等待新 runId| Pause["checkpoint --wait-for-rework<br/>检查账本"]
    Pause --> Resume["task rework --polling<br/>同一 taskId / 新 runtime"]
    Resume -->|新 runId 与返工简报| Checkpoint
    Reach -->|主 Agent 已核实停止| Reconcile["核对工作区、结果和未提交改动"]
    Reconcile --> NewRuntime["task rework --session-stopped<br/>同一 taskId / 新 runtime"]
    NewRuntime --> NewSession["按原 execution 方式交接<br/>新会话读取原任务文档"]
    Reach -->|未知| Hold["暂停派发<br/>先核实，避免同范围并发写入"]

    Kind2 -->|user-addition / scope-change| Design["先更新 index.md<br/>按需确认范围变更"]
    Design --> NewTaskDoc["创建 tasks/{newTaskId}.md"]
    NewTaskDoc --> NewTask["tasks.json 追加平铺的新 task"]
    NewTask --> Dispatch["按已选 execution 派发<br/>subagent 使用新会话"]

    Resume --> Submit["提交结果"]
    NewSession --> Submit
    Dispatch --> Submit
    Submit --> Review["主 Agent 审查"]
    Review -->|通过| Done["task reviewed<br/>流程继续"]
    Review -->|仍需修订| Existing
```

修订已有 task 时，返工说明追加在原任务文件中，至少记录来源、原因、修改要求、验收条件和返工标识；该文件是执行要求的单一事实源。例如：

```markdown
## 返工记录

### R1（rework-1）
- 来源：主 Agent review
- 原因：权限边界未覆盖管理员只读场景
- 修改要求：补齐只读管理员的服务端校验和页面提示
- 验收条件：原 task 的验收标准通过，相关权限用例重新验证
```

`tasks.json` 只保留返工标识与状态，并由 `runtimes[].reworkId` 指明某次执行对应的返工记录，不重复保存完整要求。返工正文始终追加在原 task 文件中，不创建 `reworks/` 目录；结果仍写入原任务声明的结果路径。

对于已有 task 的用户返工，主 Agent 通过 `task request apply <requestId>` 将请求追加到原 task 文件并更新账本；审查返工由 `task review --rework` 完成相同的追加和状态更新。Copilot 子窗口没有由 CLI 暴露的会话定向消息 API，因此在开始修改前及安全检查点执行 `task checkpoint <taskId> --run-id <runId> --wait-for-rework`。没有返工时命令立即返回 `continue`；发现返工时，CLI 将旧 runtime 标为 `paused_for_rework` 后保持等待。主 Agent 用 `flow wait` 观察账本中的 `runtimeStatus`，确认暂停后执行 `task rework <taskId>`。该命令登记新 runtime；等待中的 checkpoint 核对 Agent 类型与工作区，标记新 runtime 为 `running`，再返回新 runId 和返工简报。子窗口按新 runId 继续并提交。DSH 可以用宿主 `send_message` 要求子代理暂停；后续交接仍走同一账本等待流程。

子代理会话停止后，其进程内检查点也停止。主 Agent 只有在核实旧会话确实停止后，才能运行 `task rework <taskId> --session-stopped` 创建新 runtime 和新会话；新 runtime 保留原 `taskId` 与返工标识，并记录新 `sessionRef`。会话状态不明时暂停，不能通过 CLI 推测已停止，也不能重叠派发。

独立新增或调整范围时，按请求暂存、更新 `index.md`、必要时确认需求变更、创建新的平铺任务文档、追加 `tasks.json`、最后派发的顺序执行。`task request add` 可由子代理提交请求，主 Agent 通过 `task request list` 或 `flow wait` 取得；只有主 Agent 负责更新共享文档、登记和调度。新 task 的依赖用 `dependsOn` 表达，`origin.reportedFrom` 记录请求来源但不自动建立依赖。采用 `subagent` 执行时，为这个新 task 创建新会话。

已有 task 的每轮提交仍由主 Agent 审查。审查通过后 task 才能标记 `reviewed`；仍不通过则在同一任务文件追加下一条返工记录并重复此流程。因返工发生变化的测试、验收和审查证据必须重新执行或核实，旧证据不能自动代表当前版本通过。

检查失败或代码审查发现实现缺陷时，不等待后续人工验收节点，先记录证据并由主 Agent 判断受影响的原 task，再走本节的 task 返工路径；修复后重新执行受影响的检查和审查。如果判断中发现用户要求已超出原确认范围，则另建变更请求并按“先更新 `index.md`，再建任务文档和新 task”的路径处理。人工确认拒绝时，账本保留该节点和决策说明，流程状态为 `rejected`，不产生下游 `nextActions`；这个状态不负责停止已经运行的独立宿主会话。如需继续，由用户另行发起需求或明确修订流程。

### 7.3 节点与流程状态

| 对象 | 状态 | 含义 |
| --- | --- | --- |
| 节点 | `pending` | 依赖未满足 |
| 节点 | `ready` | 依赖已满足，等待派发或执行 |
| 节点 | `running` | 已派发，正在执行 |
| 节点 | `waiting` | 等待人工确认或外部条件 |
| 节点 | `completed` | 普通阶段达到完成条件，编码任务的结果仍需审查 |
| 节点 | `confirmed` / `rejected` | 人工通过或拒绝，拒绝不能放行 |
| 节点 | `reviewed` | 结果通过审查 |
| 节点 | `blocked` / `failed` | 无法继续或执行失败 |
| 流程 | `running` | 存在就绪或执行中的节点 |
| 流程 | `waiting_confirmation` | 需要用户决定 |
| 流程 | `blocked` | 关键依赖缺失，无法推进 |
| 流程 | `completed` | 全部必需节点与门禁通过 |
| 流程 | `failed` | 执行失败，由主 Agent 处理失败原因并决定是否返工 |

### 7.4 并发写入与中断恢复

1. **跨进程保护**：账本读写只发生在运行进程内，请求按到达顺序串行处理，因此多个 CLI 进程并发不会互相覆盖。写入采用临时文件加 `rename` 原子替换，避免命令中途失败留下半截 JSON；Windows 下目标被占用时的替换行为仍需实测。
2. **唯一标识**：需求 ID、节点 ID、任务 ID 与运行 ID 用于关联结果和区分重试；提交必须匹配当前运行 ID。
3. **结果引用类型化**：结果可以是账本内联摘要、结果文件路径或经验证可恢复的会话结果；仅存在于内存的结果不保证重启可用。
4. **重启核对**：运行进程端点由工作区路径派生，进程退出后端点由内核释放，因此「能否连上端点」是存活判定的权威依据。CLI 按需拉起运行进程；发现 lock 残留但无人监听时，用 `rename` 原子抢占回收权并重启（并发启动只有一个进程接管），lock 内记录 pid、token 与 `reclaimed`。持锁进程关闭时只在 token 仍是自己的情况下删除锁文件，锁已易主或不可读时直接跳过，不会误删他人锁文件，也不会让关闭流程失败。`running` 任务在中断后不自动重发：`status` 与 `check` 会列出未回写的 `running` 节点并提示核对结果文件与宿主会话。确认会话已停止后，主 Agent 保留旧 runtime 历史并可为原 taskId 创建新 runtime；会话状态不明时先核实，避免重叠派发。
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
lm-spec init --flows a,b --default-flow a \
             --docs-root docs [--skills x,y] [--mcps a,b] \
             [--skill-install project|shared|skip] \
             [--templates copy|skip] \
             [--agents copilot,dsh] [--gitnexus-index yes|no] [--gitnexus-download yes|no] \
             [--gitnexus-storage <项目内相对路径>] [--preview]  # config/variables 是团队文件；Agent 与本机状态写入 user.yaml
lm-spec clean [--preview] [--keep-shared]                      # 清除 init 生成的 .spec、AGENTS.md 标记段与公共技能；默认直接删除
lm-spec setup [--agents copilot,dsh] [--preview]                # 初始化或切换本机 Agent；补齐资源并重建缓存
lm-spec change user [--flows a,b] [--default-flow a] [--agents copilot,codex] [--preview] # 切换本机流程和 Agent
lm-spec change global [--flows a,b] [--default-flow a] [--agent copilot] [--preview] # 切换团队默认流程和推荐 Agent
lm-spec config [--json]                                        # 查看 config、variables、user 的合并配置
lm-spec doctor                                                # 配置、模式、资源存在性（L06）、适配器与宿主检查
lm-spec upgrade [--preview]                                   # 更新团队启用流程的随包资源，迁移旧本机设置并重建缓存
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
lm-spec task status [--full]                                 # 默认精简节点状态；--full 附加运行活动与启动详情
lm-spec task next [--limit <n>]                              # 当前 ready / waiting 节点
lm-spec node prompt <node> [--design <slug>]                 # 输出指定节点完整输入卡
lm-spec node prompt --next [--design <slug>]                 # 仅在唯一节点可处理时自动取卡
lm-spec node start <code-check-node> [--design <slug>]       # 标记 code-check 运行；返回 runId 和可用的原生 handoff
lm-spec node report <code-check-node> --run-id <id> --result-json <JSON> # 写入待主会话核对的报告，不触发 routing
lm-spec flow wait [--design <slug>] [--interval-ms 1000] [--timeout-ms <毫秒>] [--full] # 变化项；动作变化时才返回 nextActions
lm-spec flow active-tasks                                     # 列出所有账本中尚未 reviewed 的任务
lm-spec node input <node> --answers-json <JSON> [--prompt] [--full] # 保存回答；可附带更新后的节点卡
lm-spec node complete <node> [--run-id <id>] [--result-json <JSON>] # 校验产物并提交阶段结论
lm-spec task confirm <node>[,<node>...] --note "..."         # 合并确认点可一次传多个
lm-spec task reject <node> --reason "..."                    # 回退意图取节点 onReject
lm-spec task check [--report md|json]                        # 门禁报告，error 时退出码非 0

# 任务与执行
lm-spec task add <node> --title "..." [--id task-x] [--depends-on a,b] [--resource f] [--agent copilot|dsh] [--mode inline|subagent]
lm-spec task list [--status <state>] [--full]                # --full 附加运行和会话详情
lm-spec task show <taskId>                                   # 含按节点渲染的任务简报
lm-spec task dispatch <taskId> [--agent copilot|dsh] [--manual] # --manual 交主会话内联执行
lm-spec task submit <taskId> --status succeeded|blocked|failed --summary "..." [--artifact p]
lm-spec task submit <taskId> --verdict <file>
lm-spec task review <taskId> --pass|--rework --note "..." [--actor main]
lm-spec task rework <taskId> [--result <file>] [--session-stopped] # 原任务返工；Copilot 自动走账本检查点
lm-spec task checkpoint <taskId> --run-id <id> [--wait-for-rework] [--timeout-ms <ms>] # 安全检查点；可等待新 runId
lm-spec task resume <taskId> --note "..."                      # blocked 补齐条件后回到 running

# 项目地图同步
lm-spec guide preview --target <相对 guide 目录路径> --content "..." | --file <f>
lm-spec guide apply
lm-spec task archive                                         # 输出归档目标路径与计划，不自动移动文件
```

`node prompt --next` 只在当前恰有一个 `ready` 或 `waiting` 节点时自动生成输入卡；候选为零或多个时返回清楚的诊断，要求主 Agent 显式指定节点。输入卡将当前一轮已激活的问题、说明、类型和选项值合并成统一请求；资源选择后再展示条件问题。适配器把请求映射为宿主原生提问工具参数，主 Agent 调用实际可用的工具；工具不可用或字段类型无法完整映射时，才按同一请求一次性语言兜底。DSH 使用 `ask_user_question`；Codex 在根会话且当前模式允许时使用 `request_user_input`；Copilot 尚无 lm-spec 到 VS Code QuickPick 的桥接。回答最终统一归一为字段 ID 并由 `node input` 校验、保存。输入卡还会列出上游产物和 `references` 作为按需查阅的上下文；`dependsOn` 仍只决定流程先后，不等价于强制阅读。状态类命令默认省略不变或详细运行数据，需要排查时使用 `--full`；`flow wait` 只在下一步动作变化时返回 `nextActions`，传入 `--full` 可强制返回完整快照。`node input` 默认只回显已保存字段名和发生变化的下一步动作；`--full` 回显完整答案，`--prompt` 附带更新后的当前节点卡，或在当前节点已结束且唯一下游节点可处理时附带下游节点卡。

`dispatch` 写出的任务简报除 §8.1 各节外，还会为声明了 `template` 的产出附上渲染后的文档骨架与模板来源，见 §5.5。子代理交接传递技能和附加资料路径，避免在提示中复制正文；Copilot 将路径作为附件，Codex 原生子代理请求带文件列表，DSH 提示中列出路径。子代理无法读取文件时必须报告受阻，不能当作已加载。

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
项目地图同步        pending     依赖 主 Agent 审查
交付与收尾          pending     依赖 项目地图同步

下一步：
  lm-spec task confirm discovery-approval --note "结论"
```

阶段节点行的依据来自 `node complete` 记录的输出文件；编码节点依据所属 task 状态聚合；`next` 与 `status` 共用同一份推导结果，命令串可直接复制执行。

### 8.3 MCP 接入模式与聚合网关

MCP 有两种接入模式，由 `.spec/user.yaml` 的 `resources.mcpMode` 记录，`setup` 向导可选择，默认 `local`：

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

Copilot 适配器通过 VS Code CLI 在独立窗口启动新 Agent 会话：

```bash
code chat --mode agent --new-window --add-file <任务规格> --add-file <参考文件> "<任务简报>"
```

- 创建任务时写入 `tasks/<taskId>.md`，派发通过 `--add-file` 引用原任务文件，不覆盖用户编辑。已有旧账本仍支持旧简报路径。
- `subagent` 任务会附加技能文件、相关资料和 MCP 说明文件。MCP 配置本身不随单个任务重新写入；工具是否可调用由当前 Copilot 会话提供，缺失时必须回报 blocked。
- 子 Agent 完成后调用 `lm-spec task submit` 回写结果，取代原来的 MCP 完成协议。未回写时任务保持「已启动，等待结果」；结果文件存在只辅助判定，不替代审查。
- Copilot `subagent` 任务不走 Agent Host `create_session`；适配器调用 `code chat --mode agent --new-window` 启动独立窗口，任务简报及附件随启动参数传入。若 `.spec/user.yaml` 的 `agents.copilot.profile` 指定本机 profile，适配器会将 `--profile <名称>` 放在 `chat` 子命令前，以沿用该 profile 的 Copilot 模型和登录状态。
- `code chat` 不回传稳定会话 URI。账本记录 `sessionRef.kind=copilot-chat` 和工作区，不伪造 `sessionId`；`running` 表示 CLI 已将启动请求送达 VS Code，不表示模型已完成。
- `resume` 一律返回 `blocked` 并提示人工处理，能力声明 `resume: false`。返工走 checkpoint 账本轮询，不依赖 Copilot 会话 API。
- Windows 上 `code` 解析到 `.cmd` 垫片，Node 自 CVE-2024-27980 起不允许无 shell 启动 `.cmd`，适配器改为经 `cmd.exe` 手工加引号执行；cmd.exe 会重新解释换行与 `& | < > ^`，这类简报会被明确判为 `failed` 并提示改用 `--add-file` 或把 `LM_SPEC_CODE_CLI` 指向真实 `.exe`。

### 9.2 DSH 适配器与主会话通知

首版以本机 `dsh 0.2.2-rc.3` 的 headless 模式为基础，简报走 stdin，避免命令行转义问题：

```bash
dsh --profile headless --json -            # 新建会话，任务简报由 stdin 传入
dsh --profile headless --json --session-id <id> -   # 续接已记录的 headless 会话
```

- 通过进程退出码与 `--json` 事件流判断执行结果，并把结果写入 `resultFile` 后 `submit`；`finished` 把退出码、stdout、stderr 透出给上层。
- CLI 的 headless 适配器仍负责独立 DSH 进程启动、结果读取与受限的会话恢复；它与 DSH 桌面插件中的原生子代理不是同一执行通道。
- DSH 原生子代理仍由当前主会话调用 `subagent` 和 `send_message`；Copilot 子任务由适配器调用 `code chat --new-window` 启动，不调用 Agent Host 的 `create_session` 或 `send_message`。DSH 子代理的会话身份来自宿主返回；Copilot CLI 不提供稳定会话 URI，因此只记录会话类型和工作区。两类任务完成后仍需 `task submit` 与主 Agent `review`；code-check 仍由主会话检查结论并用同一 runId `node complete`。
- Copilot 返工默认走账本轮询，不需要 `--polling`：子代理在安全检查点运行 `task checkpoint --wait-for-rework`；主 Agent 用 `flow wait` 观察 `runtimeStatus=paused_for_rework`，再运行 `task rework` 登记新 runtime。checkpoint 以原 taskId、旧 runId、当前 reworkId 和相同工作区定位新 runtime，然后返回新 runId 与最新任务简报。若 checkpoint 先超时退出，子代理之后再次运行该命令仍可接手新 runId。`flow wait` 只观察账本，不中断会话；长工具调用完成前不会到达安全检查点。确认旧 Copilot 窗口已停止时，主 Agent 可用 `--session-stopped` 在新 VS Code 窗口启动返工；状态不明时不能并发重派。
- 其他宿主若没有等效的会话通知 API，code-check 子代理使用 `node report <node> --run-id <id> --result-json <JSON>` 把待核对结论写入账本；主 Agent 调用 `lm-spec flow wait` 观察变化，核对后用同一 runId `node complete`。`node report` 不触发节点 routing，CLI 只观察账本并返回下一步动作，不控制模型思考或对话生命周期。
- 续接条件按序校验：`sessionRef.kind === 'dsh-headless'` → 存在会话 ID 和原工作区 → JSONL `session` 事件回报的会话 ID 与工作区均匹配（Windows 下忽略大小写），任一不满足即终止未确认进程并阻塞。原生 DSH 子代理（`dsh-subagent`）不能由 headless 接管，直接 `blocked`。
- 本机 `dsh 0.2.2-rc.3` 的 headless JSONL 协议会在任务开始前输出 `{ type: 'session', sessionId, cwd }`，`--session-id` 对未知会话报错；适配器据此完成恢复握手。聚焦测试覆盖事件解析、错误 ID、错误工作区和账本 `runId` 对齐；尚未执行真实 DSH 模型任务端到端验证。

DSH 原生子代理 handoff 由 `adapters/dsh/hooks/` 准备；Copilot 使用 `adapters/copilot/` 中的 CLI 启动器，在独立 VS Code 窗口传入任务简报与附件。Copilot CLI 路径没有稳定的子会话 ID，也没有接入定向消息。Copilot 子任务通过 `task checkpoint` 检查账本；DSH 子任务仍由主会话调用宿主 `send_message`。两种方式都不假设 MCP 一定可用，工具缺失时子代理应报告 blocked。

code-check 的 node start 先解析当前生效节点的技能和 MCP 声明，再构造宿主交接；准备失败时不写入 running。子代理节点必须先 start 才能 complete，CLI 和账本操作层都校验状态与 runId。若子代理会话确认已停止且没有报告，主 Agent 用 node abort 记录中断原因并解除 in-flight 状态；节点进入 blocked，随后 node input 空对象将其恢复为 ready。node abort 需要明确的 session-stopped 确认，且已有报告时拒绝中止，避免丢弃可审查结论。flow wait 快照显示运行中的 node runId，便于恢复会话后继续操作。

### 9.3 Codex CLI 适配器

Codex 通过 `codex exec --json` 启动非交互任务，把完整指令从 stdin 传入，避免将多行技能与任务上下文拼入命令行。适配器读取 JSONL 的 `thread.started.thread_id` 并记入运行会话。原会话仍可用时，返工只能通过适配器实际声明并核验的会话通知或检查点流程交接；会话已停止时，主 Agent 核对工作区后为同一 taskId 建立新 runtime，不要求新 runtime 复用旧 thread。

```bash
codex exec --json --cd <workspace> -
codex exec resume --json <thread_id> -
```

`subagent` 原生交接会携带技能和附加资料路径，不把正文重复塞进 prompt；文件路径通过 handoff 的 `files` 字段交给宿主子代理。Codex CLI `exec` 任务提示也只列路径，因此子代理须确认能读到文件。MCP 服务并非由每次任务派发临时配置；工具仍须在 Codex 宿主配置中可用。没有取得 `thread_id` 时仍可记录启动结果，但不能据此承诺原会话可通知或恢复；会话停止后的返工按 §7.2 使用新 runtime 和同一 taskId。当前适配器支持启动和按 thread ID 续接，状态查询、读取结果与取消仍不支持。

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
| 通知运行中会话 | 能否向指定会话追加指令或通知其在检查点暂停 |

首版实际声明（`lm-spec doctor` 的 `adapters` 字段可直接查看）：

| 能力 | Copilot | DSH | Codex |
| --- | --- | --- | --- |
| `start` 启动任务 | 支持 | 支持 | 支持 |
| `queryStatus` 查询状态 | 不支持 | 支持（依据宿主状态或进程事件） | 不支持 |
| `readResult` 读取结果 | 不支持 | 支持 | 不支持 |
| `cancel` 取消 | 不支持 | 不支持（无可靠中止手段） | 不支持 |
| `resume` 续接原会话 | 不支持（没有稳定会话 ID API） | 仅有可核验 headless 会话 ID 时支持 | 支持（Codex thread ID 与工作区匹配） |
| 宿主原生定向消息准备 | 不接入；Copilot 用 checkpoint 轮询 | DSH `send_message` | 未接入 lm-spec 适配器 |

DSH 宿主消息能力由适配器的 `prepareSubagentMessage` 生成工具名和参数，再由当前主 Agent 调用宿主；Copilot 不使用该路径。Copilot 子代理在安全检查点主动检查账本，主 Agent 用 `flow wait` 观察；若原会话已停止，主 Agent核实后为原 taskId 创建新 runtime，并通过 `code chat --new-window` 启动返工窗口，不登记成独立新 task。

不支持的操作直接提示不可用；不得因为流程 YAML 写了某个要求，就假设宿主已经具备该能力。

宿主识别由适配层负责：DSH 和 Codex 使用各自的环境标识及会话 ID；VS Code 环境标识只能说明运行在 VS Code，不能独自证明执行者是 Copilot。因此 Copilot 仍可由流程、项目或命令显式指定。返工始终沿用原 taskId 和执行计划；原会话可联络时沿用该会话，已停止时经核实后创建新的 runtime/session。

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

`L07`（项目地图有变更但尚未应用）与 `L08`（验收证据未覆盖方案声明的测试项）尚未实现：账本目前没有项目地图变更与测试项覆盖的记录字段，需要先在 `guide apply` 与验收节点写入可核对的记录，再据此判定。在此之前这两条不作为已实现能力声明。

## 11. 首版范围与路线

| 版本 | 范围 |
| --- | --- |
| 首版 | 已实现：`init` / `setup` / `change user` / `change global` / `upgrade` / `doctor` / `skill` / `catalog` / `agents` / `mcp config` / `template`、三层配置与变量解析、内置流程加载与同名覆盖、全局及流程命名空间文档模板与项目覆盖（§5.5）、资源来源清单与宿主清单（§4.1、§4.2）、本机资源清单与缓存过滤、`tasks.json` 账本状态机（含确认理由与确认人留痕）、用户追加请求暂存、`index.md` 更新门禁和新平铺 task 登记、按需运行进程与 IPC 及空闲自退、流程快照和请求感知的持续等待、任务派发与结构化回写、返工迭代历史、Copilot/DSH/Codex 适配器与会话续接、节点资源交接及公共 lifecycle hooks、项目地图定位与确认写入、`check` 门禁 `L01`–`L06` 与 `L09`–`L13`。DSH 与 Copilot 的子会话创建和定向消息由当前主 Agent 调用宿主工具；CLI 负责生成交接参数、保存实际会话身份并校验账本状态。桌面宿主中的真实工具调用仍需实机端到端验收。 |
| v1.x+ | DSH 可视化界面接入；更多适配器（Cursor 等）；节点插件与 Hook 扩展；归档自动移动与多需求并排；上游产物存在性自动核对；`L07` / `L08` 门禁及其所需记录字段；按已确认计划自动拆分任务；`forbidParallel` 派发前冲突检查；`check` 节点自动执行命令并按退出码判定 |

§7.2 的任务文件返工记录、检查点交接和中断后新 runtime 接手已接入 CLI、账本和 DSH/Copilot 交接适配器；单元和黑盒测试验证了生成的宿主调用参数及状态握手。桌面宿主的真实工具执行仍待实机验收，流程不能把交接描述当作已完成的宿主操作。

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
| 项目地图 | 配置的项目地图目录下描述系统当前行为的长期文档 |
| 节点 | 流程中的一个阶段，例如需求调研、方案确认、编码实现 |
| 任务 | 节点内可派发、可回写结果、可审查的执行单元 |
| 账本 | `tasks.json`，节点与任务状态的唯一权威记录 |
| 适配器 | 把统一任务请求映射到 Copilot、DSH 等宿主能力的模块 |
| 宿主清单 | `agents.yaml`，记录各执行宿主的 MCP 配置位置与写法；`mcp config` 与探测共用（§4.2） |
| 资源清单 | `catalog.yaml`，记录技能与 MCP 的远程来源与获取指引（§4.1） |
| 门禁 | 允许流程继续前必须满足的条件，含人工确认与 `check` 校验 |
