# lm-spec

lm-spec 是项目文档与研发流程 CLI。它在项目中初始化流程、文档模板、技能和 MCP 配置，再通过节点与任务推进需求、方案、实现、验证和返工。它适用于前端、后端、插件和桌面工具等项目。

本文介绍当前源码版本的用法。npm 上已发布的版本可能尚未包含本仓库中的新命令，请以安装版本的 `lm-spec --help` 为准。架构与设计背景见 [DESIGN.md](./DESIGN.md)。

## 安装

要求 Node.js 24.9.0 或更高版本。

```powershell
npm install --global lm-spec
lm-spec --help
```

更新 npm 安装版：

```powershell
npm install --global lm-spec@latest
```

参与 lm-spec 源码开发时，可在源码目录运行 `npm install`、`npm run build` 和 `npm link`。`npm link` 会把全局命令指向本机源码，修改源码后需要重新构建。

## 初始化项目

在需要使用 lm-spec 的项目根目录执行：

```powershell
lm-spec init
```

交互向导会依次询问：

1. 选择使用的 Agent 工具，可多选。
2. 选择流程模板，可多选；选择多个时再选默认流程。`standard` 是通用流程，`front-end` 是前端专项流程。
3. 选择功能说明按页面 `page` 还是模块 `module` 组织，填写文档根目录；页面模式还需确认页面源码根目录。
4. 选择是否向 `AGENTS.md` 注入 lm-spec 指引；选择注入时，文件不存在会创建，已有文件保留原有内容。
5. 选择技能安装位置和技能；再为所选 Agent 选择 MCP 配置位置、选择 MCP 和接入方式。
6. 检查缺失资源，按提示确认安装或配置，最后预览并确认初始化。选择 GitNexus 后，项目解析另行询问。

技能会先检查项目 `.agents/skills` 和用户级公共技能目录。MCP 按 Agent 配置文件中的服务名检测，服务名存在不代表已连接成功。Copilot 使用用户级 MCP 配置时，会处理本机默认 VS Code profile 和已存在的其他 profiles；DSH 的 profile 按向导填写。

向导确认的资源安装或 MCP 配置可能立即生效；最后取消项目初始化不会撤销已经确认的资源操作。

初始化会把所选流程的 YAML 复制到 `.spec/flows/`，后续可直接在项目中定制；已有同名文件会保留。CLI 从 `.spec/flows/` 读取项目流程，并将合并结果生成到 `.spec/.cache/flow/`。

## 项目目录

初始化结果取决于选择与项目已有文件，常用位置如下：

```text
项目根目录/
├── AGENTS.md                   # 选择注入时包含 lm-spec 指引
├── .agents/skills/             # 选择项目级安装时的技能目录
├── .spec/
│   ├── config.yaml             # 团队配置，通常提交 Git
│   ├── user.yaml               # 个人覆盖，不提交 Git
│   ├── sync-baseline.json      # 团队节点资源同步基线，通常提交 Git
│   ├── flows/                  # 项目流程模板
│   ├── templates/              # 项目可定制的文档模板
│   └── .cache/                 # CLI 生成的本机缓存，不提交 Git
│       ├── config.yaml         # 团队配置与个人配置的合并结果
│       └── flow/               # 按生效资源生成的执行流程
└── docs/                       # 默认文档根目录，可配置
    ├── features/               # 默认长期功能说明目录，可配置
    └── design/                 # 默认单次需求文档目录，可配置
```

`output` 决定文档根目录、功能说明和需求文档的实际路径。流程和文档模板的项目副本可按项目需要调整。

流程节点在每个 `outputs[]` 中显式填写完整模板 ID。所有内置模板都按流程命名空间存放，例如 `standard/requirements`、`standard/evidence` 和 `front-end/feature-design`；内置文件放在 `assets/templates/<流程>/<模板名>.md`，项目定制副本默认从 `.spec/templates/<流程>/<模板名>.md` 读取，也可由 `config.yaml` 的 `templates.dir` 改写。项目文件只覆盖同 ID 模板，不跨流程回退。初始化时只复制所选流程引用的模板；可用 `lm-spec template front-end/feature-design` 查看指定骨架。

某些节点只会按任务需要使用部分技能或 MCP 时，可在流程节点设置 `resourceSelection: true`。节点输入卡会要求 Agent 在聊天窗展示“全部”、各项资源和“都不选”，等用户选择后再执行；未设置该字段时沿用默认行为，读取全部已声明资源。资源选项来自该节点的 `prerequisites`，不会更改项目安装清单。

```yaml
- id: p1-discovery
  type: agent
  resourceSelection: true
  prerequisites:
    skills: [brainstorming]
    mcp:
      - { server: yunxiao, tools: [get_work_item, get_workitem_file], required: false }
      - { server: figma, tools: [get_node], required: false }
    tools: [read, search]
```

## 团队配置与个人配置

`.spec/config.yaml` 保存团队默认流程、文档路径、推荐资源和各节点资源。`.spec/user.yaml` 保存个人覆盖及本机实际可用的技能、MCP；同名对象递归合并，列表整体替换，未填写的配置沿用团队值。

```powershell
lm-spec config user   # 交互设置个人资源选择和写入位置
lm-spec view config   # 查看合并后的生效配置
lm-spec doctor        # 检查配置、技能、MCP 和执行环境；TTY 下可选择打开工作台
lm-spec doctor --web  # 直接启动本机 Design / 节点 / Task 工作台
lm-spec doctor --json # 输出诊断 JSON（适用于脚本）
```

已初始化的项目缺少 `user.yaml` 时，`config user` 在用户确认保存后创建它。`doctor` 会列出资源状态和检查过的位置；它对本地 MCP 的检测主要依据配置文件中的服务名。工作台按任务账本里的 Agent 对项目分类，显示 Design、节点和 Task 状态，并每两秒刷新；项目索引保存在用户目录 `~/.lm-spec/cache/projects.json`。服务只监听本机回环地址，关闭 CLI 即停止。

例如，个人只调整 `standard` 流程调研节点的技能：

```yaml
# .spec/user.yaml
version: 2
flowResources:
  standard:
    nodes:
      discovery:
        skills: [brainstorming]
```

这里的技能列表完整替换该节点的团队技能列表；不填写的节点和字段沿用团队配置。`skills: []` 表示该节点不使用技能。生效资源还受 `resources.skills/mcps` 限制：未在资源清单中的技能或 MCP 不进入缓存执行流程，其专属指令也会被过滤。

## 同步配置与流程

| 修改内容或用途 | 命令 | 作用 |
| --- | --- | --- |
| 修改团队 `config.yaml` 中的节点资源 | `lm-spec update config` | 同步到项目流程模板并重建缓存 |
| 修改 `.spec/flows/*.yaml` 中的节点资源 | `lm-spec update template` | 同步到团队 `config.yaml` 并重建缓存 |
| 修改个人 `user.yaml` 或准备本机资源 | `lm-spec update user` | 按团队资源清单补齐本机资源，将实际可用项写入 `user.yaml` 并重建缓存 |
| 将项目中的内置配置、流程和模板升级到当前 CLI 版本 | `lm-spec upgrade` | 覆盖 CLI 管理的默认流程和模板，补齐配置默认项，并重建缓存；`--preview` 可先查看改动 |
| 编辑配置或流程后执行完整同步 | `lm-spec update` | 先以流程模板为来源同步团队节点资源，再按合并配置同步本机资源并重建缓存 |
| 首次在本机接入已有项目 | `lm-spec setup` | 与完整 `update` 执行同一流程：先以流程模板为来源同步团队节点资源，再同步本机资源和缓存 |
| 查看完整更新计划 | `lm-spec view update` | 预览更新，不写入配置或安装资源 |

`update` 适合日常修改后的完整同步；如果直接修改的是团队 `config.yaml` 中的节点资源，应先运行 `lm-spec update config`，再按需运行 `lm-spec update`。修改个人 `user.yaml` 后可使用 `lm-spec update user`。

`upgrade` 用于同步新版 CLI 随包提供的资源。它只替换项目中已存在、且属于启用流程的内置流程和模板；不会新增缺失文件，也不会删除其他流程或模板。配置只补齐缺少的默认项并保留现有值，升级后重建缓存。项目另建的自定义流程和模板会保留；要定制时请使用自己的名称，并在项目配置或流程中引用。

双向同步只处理节点技能、MCP 和资源专属指令；节点的通用任务说明、依赖关系和产出路径由流程模板管理。`update template` 不会自动把新增依赖加入 `resources.skills/mcps`；需要使用的资源应同时出现在生效资源清单中。

`.spec/sync-baseline.json` 记录团队配置与流程节点上次同步的状态，应随团队配置和流程模板一起提交。初始化时，双方一致则自动创建基线。如果同一节点两边都有冲突性修改，或者目标一侧有尚未同步的修改，CLI 会停止并提示核对。已有项目首次同步时若没有基线且两边不一致，先人工核对并对齐，再执行同步。

缓存由 CLI 生成，不要手工编辑。修改 `config.yaml` 或 `user.yaml` 后需要运行相应更新命令，才能刷新 `.spec/.cache/config.yaml` 和 `.spec/.cache/flow/`。

## 多人协作

项目负责人 A 执行 `lm-spec init` 后，将团队配置、流程、文档模板和同步基线提交到项目仓库。个人 `user.yaml`、缓存和凭据不提交。

成员 B 拉取已有项目并安装 CLI 后，在项目根目录执行：

```powershell
lm-spec setup
lm-spec doctor
```

`setup` 会按团队资源清单补齐本机技能和可自动配置的 MCP；技能安装成功、且 MCP 在已选 Agent 配置目标中存在服务名的资源才写入个人 `user.yaml` 的 `resources.skills/mcps`。团队 `config.yaml` 和流程节点定义保留不变；缓存按个人资源清单过滤不可用项。已有同名 MCP 配置保留；无法配置的资源会从个人可用清单中省略并给出提示。

B 需要使用不同安装位置或 MCP 配置目标时，执行 `lm-spec config user` 保存个人偏好；选择自定义资源时，该命令会尝试接入资源，并只把接入成功的项目写入个人可用清单。个人覆盖不会反向写入团队配置和流程模板。

## 开发一个需求

总体流程为：创建需求 → 调研与确认 → 技术方案与确认 → 拆分和执行任务 → 验证与审查 → 确认更新功能说明 → 交付。任务失败或审查不通过时，处理阻塞或按返工要求继续原会话；不能确认原会话时暂停。完整图示见 [需求研发总体流程](./DESIGN.md#61-需求研发总体流程)。

以下以 `standard` 流程和手动执行为例。命令在项目根目录运行；如有多个需求，使用 `--design` 指定创建命令输出的需求目录名。

```powershell
# 创建需求；输出包含需求目录和账本路径
lm-spec task start login --title "登录功能" --flow standard

# 查看流程状态及可执行节点
lm-spec task status
lm-spec task next

# 调研节点由当前 Agent 直接执行，写好 outputs 后登记阶段完成
lm-spec node complete discovery

# 完成方案阶段后确认，再进入编码实现节点
lm-spec task confirm discovery-approval --note "需求范围已确认"
lm-spec node complete design-and-plan
lm-spec task confirm plan-approval --note "方案和计划已确认"

# 在 taskSplit 规划节点登记编码 task；可用 --mode 明确记录执行方式
lm-spec task add implementation --title "实现登录功能" --id task-0001 --mode inline --write-scope src/pages/login

# 按任务说明交给当前会话内联执行
lm-spec task dispatch task-0001 --manual
```

自动派发的子 Agent 要在开始和重要阶段后运行 `lm-spec task progress <任务ID> --run-id <运行ID> --message "当前进展"`。开始长时间工具调用前增加 `--tool "工具名称"`，工具返回后再回报结果；CLI 不会因工具等待时间长而将其判为未知。普通进度回报超过 2 分钟后显示“状态未知”，避免把账本中的 `running` 误当作宿主仍在运行的证据。

DSH 原生子代理启动后返回 `childId`。将 `taskId` 或 `nodeId` 与输入卡一起传给 `lm_spec_start_subagent`，子代理完成或失败后，DSH 插件会通过 `SessionController` 向发起它的主会话排队通知。主会话收到通知后调用 `lm_spec_subagent_status({ childId })` 读取终态：

```powershell
lm-spec task progress task-0001 --run-id RUN_ID --source host --session-id CHILD_ID --host-status running --message "DSH 子代理仍在运行"
lm-spec task progress task-0001 --run-id RUN_ID --source host --session-id CHILD_ID --host-status completed --message "DSH 子代理已完成"
```

`--host-status` 支持 `running`、`completed`、`failed` 和 `unknown`。它只更新 Agent 状态观察，不代替子代理执行 `task submit`；账本任务状态仍由 `submit`、`review` 等 CLI 命令管理。节点子代理的通知也不代表节点已完成，主 Agent 检查输出后再运行 `lm-spec node complete`。

没有主会话通知 API 的宿主使用 `lm-spec flow wait --design <标识>` 轮询账本。命令默认最多等待 30 秒，返回节点/任务状态和下一步动作；普通进度心跳不会唤醒它。只要仍有运行中或待确认启动的并行任务，即使另一项任务让流程整体进入 blocked，命令也会继续等待状态变化。超时后可处理其他任务，再次调用。Copilot 等没有宿主查询接口的环境仍以任务提交、节点完成和最近进度回报为准；`lm-spec setup` 会安装用户级 `agentStop` hook，在账本存在未审查或未解决的任务时要求主 Agent 继续处理，包括待执行、运行中、已提交待审查、返工、阻塞和失败状态。

Copilot 用户级 hook 安装在 `%USERPROFILE%\.copilot\hooks`（或 `COPILOT_HOME/hooks`），也可运行 `lm-spec hooks install [--preview]` 单独管理。hook 配置与脚本使用独立的 lm-spec 文件，不覆盖其他 hook。Copilot hook 受宿主策略和运行环境控制；Copilot hooks 文档为 CLI 记录了连续阻止 8 次的保护上限，VS Code 的具体行为以当前宿主版本为准。hook 用于阻止常规提前结束，不能替代主 Agent 持续处理并审查；只有所有相关任务均为 `reviewed` 时才允许正常结束。

Codex 适配器通过 `codex exec --json` 派发任务，从 JSONL 事件记录 `thread_id`，返工时用 `codex exec resume` 续接该线程。Copilot、DSH 和 Codex 由独立适配器目录实现；`lm-spec doctor` 的 `adapters` 字段会列出已注册适配器能力。宿主环境不足以确认具体 Agent 时，需要由流程、项目配置或 `--agent` 明确选择。

任务节点的 `subagent` 资源上下文由流程节点声明生成：技能文件和附加资料随任务交接，MCP 服务名、工具名与节点说明也会一并传入。MCP 工具能否调用仍取决于当前 Agent 宿主配置；工具不存在时应提交 blocked，不要假装已调用。

程序可通过 npm 子路径订阅账本提交后的公共生命周期事件。订阅者必须与调用 `runOperation` 的代码运行在同一个 Node 进程中；单独启动 `lm-spec` CLI 不会把事件发送到父进程里注册的监听器。订阅函数返回取消订阅函数；hook 抛错只产生警告，不回滚已经写入的账本。

```ts
import { onLifecycle } from 'lm-spec/hooks';

const unsubscribe = onLifecycle(async event => {
  if (event.type === 'task.reviewed') {
    console.log(event.taskId, event.decision);
  }
});
```

只有用户明确要求时，才使用 `lm-spec task reset <taskId[,taskId...]> --design <需求标识> --note "原因"` 将指定的 `pending`、`running` 或 `blocked` 任务状态重置为 `pending`。命令保留所有运行历史并记录重置前状态；它不会停止宿主中可能仍在运行的 Agent。已完成、已审查或失败的任务不能通过此命令重置。

派发后记下输出的 `runId`，按任务说明完成要求，填写结果文件和节点声明的产出文件。`succeeded` 要求结果文件存在且非空，并满足节点的产出要求。下方 `RUN_ID` 替换为本次派发返回的值；返工或恢复后使用新返回的运行 ID。

```powershell
lm-spec task submit task-0001 --run-id RUN_ID --status succeeded --summary "已实现登录功能"
lm-spec task review task-0001 --pass --note "已核对实现结果"
lm-spec task status
```

到达确认节点时，由用户或主 Agent 在确认后执行：

```powershell
lm-spec task confirm discovery-approval --note "需求范围已确认"
```

审查不通过时使用 `lm-spec task review <任务ID> --rework --note "原因"` 生成返工记录；再使用 `lm-spec task rework <任务ID>` 继续。CLI 先检查返工上限，再把新 `runId` 以 `starting` 状态写入账本并交给原会话；适配器还必须回报相同会话 ID 与工作区，才会把该运行转为 `running`。缺少会话 ID、只启动了适配器或回执不匹配时，CLI 终止未确认进程、阻塞该运行并暂停提示，不会自动新建会话。`lm-spec task check` 检查当前需求的流程和产物；`lm-spec task archive` 目前只输出归档计划。

任务目录默认由 `output.design.tasksDir: tasks` 配置；返工文件默认由 `output.design.reworks: 'reworks/{taskId}/iteration-{attempt}.md'` 配置。创建任务时生成任务说明，派发不会覆盖用户修改；账本记录依赖、执行设置、返工及运行记录，每次运行使用独立 ID，提交时检查是否为当前运行。新任务返工复用结果文件，必须更新内容后才可提交。旧账本保留原来的迭代路径规则。

任务的 `execution.mode` 使用 `inline`（当前会话执行）或 `subagent`（通过适配器派发给子 Agent），通过 `task add --mode inline|subagent` 传入并由 CLI 写入账本。节点声明 `executionModeRequired: true` 时必须明确选择；派发时 CLI 按账本中的模式执行。需要并行时，创建每个任务指定 `--parallel --write-scope src/具体目录`（多个路径用逗号分隔）；只有相互允许并行、范围不重叠且依赖已经审查通过的任务才能同时派发。修改范围需要执行者遵守，并不是文件系统权限隔离。未声明范围默认不得并行；子 Agent 能力以宿主适配器实际情况为准。

`tasks.json` 中，`nodes` 记录流程阶段或确认门禁，`tasks` 只记录编码实现工作。普通 agent/check 阶段写入 `outputs` 后用 `lm-spec node complete` 登记完成；没有 outputs 的阶段也可登记完成。`taskSplit: true` 的规划节点可登记编码 task，配置 `taskTarget` 时任务归属目标执行节点；`taskExecution: true` 的节点根据所属 task 的执行和审查状态推进。例如列表任务已审查通过、详情任务仍在运行时，执行节点仍显示 `running`。确认节点由确认操作推进，不派发执行任务。

`writeScope` 是任务计划修改的项目内文件或目录。例如 `src/pages/users/list` 与 `src/pages/users/detail` 不重叠；`src/pages/users` 与前者存在父子包含，不能同时派发。该检查不覆盖接口或数据库等非文件共享资源，需要在拆分任务时另外判断。节点与任务的关系和流程图见 [设计文档](./DESIGN.md#71-账本结构)。

实际可执行节点、任务和确认点以所选流程、当前账本状态与 `lm-spec task next` 的输出为准。只有流程节点声明 `taskSplit: true` 才会提示创建编码 task；`taskTarget` 指定任务归属，`taskExecution: true` 标记任务执行节点。未配置 `taskTarget` 的旧流程仍允许任务直接归属 taskSplit 节点。Copilot、DSH 的自动派发还取决于当前宿主和适配器是否可用。

## MCP 接入

初始化或个人配置时可选择两种方式：

- `local`：将可自动生成的 MCP 配置写入所选 Agent；已有同名服务不覆盖。需要凭据或不能自动配置的服务按提示处理。
- `gateway`：Agent 配置一条 `lm-spec` 聚合网关，工具名使用 `服务名__工具名`。支持的服务需要凭据时，可用 `lm-spec login <服务名>` 配置；凭据保存在用户目录下的 `.lm-spec`，供本机项目使用。

```powershell
lm-spec view catalog      # 查看资源来源
lm-spec view agents       # 查看 Agent 配置位置
lm-spec view credentials  # 查看凭据状态，不显示凭据值
lm-spec serve mcp         # 启动 MCP 聚合网关（stdio）
```

`doctor` 检测配置状态；需要确认实际工具可用时，还应在对应 Agent 中连接服务并检查工具列表。

## 命令列表

### 配置与流程管理

| 命令 | 作用 |
| --- | --- |
| `lm-spec init` | 初始化项目 |
| `lm-spec config user` | 交互设置个人资源和写入位置 |
| `lm-spec setup` | 首次接入已有项目；与完整 `update` 执行同一流程，并安装用户级 Copilot Stop hook |
| `lm-spec update` | 编辑配置或流程后执行完整同步；先以流程模板同步团队节点资源，再同步本机资源和缓存 |
| `lm-spec update config` | 将团队节点资源配置同步到流程模板 |
| `lm-spec update template` | 将流程模板中的节点资源同步到团队配置 |
| `lm-spec update user` | 按生效配置同步本机资源和缓存 |
| `lm-spec upgrade [--preview]` | 同步当前 CLI 的内置配置默认项、默认流程和模板，并重建缓存 |
| `lm-spec view config` | 查看合并后的生效配置 |
| `lm-spec view update` | 预览完整更新 |
| `lm-spec view catalog` | 查看技能和 MCP 来源清单 |
| `lm-spec view agents` | 查看 Agent 和配置位置 |
| `lm-spec view credentials` | 查看凭据状态，不显示凭据值 |
| `lm-spec doctor` | 检查项目配置、资源和执行环境；支持 `--web` 与 `--json` |
| `lm-spec serve mcp` | 启动 MCP 聚合网关 |
| `lm-spec login <服务名>` | 配置并校验网关服务凭据 |
| `lm-spec clean` | 清理初始化生成的内容 |

### 需求与任务执行

| 命令 | 作用 |
| --- | --- |
| `lm-spec task start` | 创建一次需求流程 |
| `lm-spec task status` | 查看需求流程状态 |
| `lm-spec task next` | 查看可执行节点 |
| `lm-spec task confirm` | 通过流程确认点 |
| `lm-spec task reject` | 拒绝流程确认点 |
| `lm-spec task check` | 检查流程状态和产物 |
| `lm-spec task archive` | 查看归档计划，当前不自动移动文件 |
| `lm-spec task add` | 在声明 `taskSplit: true` 的规划节点添加 task；可通过 `taskTarget` 指向执行节点 |
| `lm-spec node complete` | 校验阶段输出并登记非 task 节点完成 |
| `lm-spec task list` | 查看子任务列表 |
| `lm-spec task show` | 查看单个任务和执行说明 |
| `lm-spec task dispatch` | 将任务派发到宿主或交给主会话内联执行 |
| `lm-spec task progress` | 回报 Agent 进度，或同步宿主查询到的子代理状态 |
| `lm-spec flow wait` | 等待账本发生有效变化；用于没有主会话通知 API 的宿主 |
| `lm-spec task reset` | 经明确请求后将指定的非终态任务重置为 pending，并保留历史 |
| `lm-spec task submit` | 提交任务结论和产物 |
| `lm-spec task review` | 审查任务，通过或要求返工 |
| `lm-spec task rework` | 继续执行返工 |
| `lm-spec task resume` | 补齐阻塞条件后恢复任务 |
| `lm-spec feature preview` | 预览长期功能说明变更 |
| `lm-spec feature apply` | 写入已预览的功能说明 |
| `lm-spec runtime` | 前台启动流程运行进程 |
| `lm-spec runtime stop` | 停止当前工作区的运行进程 |
| `lm-spec hooks install` | 安装用户级 Copilot agentStop 门禁；支持 `--preview` |

`lm-spec clean` 会删除项目 `.spec` 和 lm-spec 管理内容；公共 `lm-spec` 技能可能被其他项目共用，清理前先执行 `lm-spec clean --preview` 查看预览，或使用 `--keep-shared` 保留公共技能。更多参数可运行 `lm-spec <命令> --help`。

## 发布

维护者需要有 npm 账号及 `lm-spec` 包的发布权限，并按账号设置完成二次验证。发布前可用 `npm pack --dry-run` 检查包内容；`npm publish` 会运行项目配置的发布前检查。
