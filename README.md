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
3. 选择文档根目录；项目地图固定按业务能力组织，不再选择 `page` 或 `module` 模式。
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
│   ├── project.yaml            # 项目输出路径和公共变量，通常提交 Git
│   ├── user.yaml               # 个人覆盖，不提交 Git
│   ├── flows/                  # 项目流程模板
│   ├── templates/              # 项目可定制的文档模板
│   └── .cache/                 # CLI 生成的本机缓存，不提交 Git
│       ├── config.yaml         # 团队配置与个人配置的合并结果
│       └── flow/               # 按生效资源生成的执行流程
└── docs/                       # 默认文档根目录，可配置
    ├── guide/                  # 项目业务与代码地图，可配置
    │   ├── README.md           # 能力地图入口
    │   ├── glossary.md         # 共享术语
    │   ├── capabilities/       # 按能力拆分的业务与代码说明
    │   └── scenarios/          # 跨能力流程
    └── design/                 # 默认单次需求文档目录，可配置
```

`.spec/project.yaml` 的 `output` 决定文档根目录、项目地图和需求文档的实际路径；`templates.dir` 决定项目文档模板目录。流程和文档模板的项目副本可按项目需要调整。
旧项目从 `.spec/variables.yaml` 迁移时，在项目根目录运行 `lm-spec upgrade`；CLI 会把旧配置合并去重写入 `.spec/project.yaml`，成功后删除旧文件并重建缓存。

流程节点在每个 `outputs[]` 中显式填写完整模板 ID。所有内置模板都按流程或用途命名，例如 `standard/requirements`、`front-end/feature-design` 和 `guide/capability`；项目地图默认写入 `docs/guide/`，由 `.spec/project.yaml` 的 `output.guide` 配置路径。项目可在 `.spec/templates/guide/` 定制地图模板。初始化时复制所选流程声明的模板；可用 `lm-spec template guide/capability` 查看骨架。

## 流程节点与资源

流程文件只接受 `version: 2`，节点类型为 `agent`、`code-check`、`human`、`action`；旧协议和旧式平铺节点字段不会加载。节点开始交互、任务意图、任务动作和节点流转分别写在 `lifecycle.start.interactions`、`lifecycle.userIntents` 与 `lifecycle.routing`。`task.register` 登记任务，`task.dispatch` 声明任务派发策略，`task.rework` 与 `task.create` 处理执行中的返工或新增任务；节点结论使用 `node.complete`、`node.retry`、`node.rework`、`node.pause`。按依赖进入节点；用 `lm-spec node prompt --next` 获取唯一可处理节点的完整执行上下文，有多个节点可处理时再指定节点 ID。`presentation` 决定 Agent 在聊天窗展示多少节点内容，不裁剪 CLI 返回的执行上下文。节点输入会先合并为一份带问题说明、字段类型和选项值的结构化请求；适配器按宿主能力准备原生提问工具参数，能完整表达时由主 Agent 调用工具展示，不能表达或工具不可用时才一次性语言兜底。用户回答仍由 `lm-spec node input` 校验并保存。资源选择后才生效的问题会等选择提交后再出现。`dependsOn` 控制流程先后，不代表其中列出的产物必须逐项阅读；上游产物和 `references` 都是按需查阅的上下文引用。编辑项目源模板后运行 `lm-spec setup` 重建缓存。升级内置模板前请先备份团队定制，检查 `lm-spec upgrade --preview`。已有需求应沿用创建时的节点图，切换结构之前先完成或另行迁移在途需求。

| 配置 | 运行含义 |
| --- | --- |
| `type` | `agent` 执行阶段工作；`code-check` 独立审查代码，不要求文件产出；宿主支持通知时回传主会话，否则写入账本并由 `flow wait` 观察；主会话核对后完成节点；`human` 收集用户决策；`action` 执行注册操作。目前注册 `guide.sync` |
| `presentation` | 可选的聊天展示策略：`auto`（默认，按节点类型处理）、`compact`（简要说明但保留必需交互）、`full`（首次进入时展示完整执行卡）。不改变 Agent 获取的完整执行上下文、产物或账本 |
| `dependsOn`、`references` | `dependsOn` 控制节点先后；输入卡列出对应上游产物供按需查阅。`references` 补充其他参考产物，也不要求逐项读取 |
| `execution` | `agent` 与 `code-check` 节点使用 `inline` 或 `subagent`；编码任务的执行方式由 `task.dispatch` route 配置，并可逐任务覆盖 |
| `lifecycle.start.interactions` | 节点开始时按序收集选择或补充信息，支持 select、multiSelect、confirm、text、textarea、number、file。file 的值为路径文本，动态任务列表用 `source: ledger.tasks` |
| `task.register` route | 规划节点登记任务，必须有可追踪的 `id`；`input.targetNode` 指向下游编码节点，省略时由本节点执行 |
| `lifecycle.completion` | `user-explicit` 要求 Agent 等用户明确要求完成或进入下一步后再结束节点；`all-tasks-reviewed` 由所有归属任务的审查状态推导完成 |
| `resources` | `choose` 选择、`all` 按条件使用、`none` 禁用。按 `items` 顺序混排 skill、mcp、tool。必需项缺失时需调整选择或补齐资源 |
| `instructions`、`outputs` | 执行边界与产物。`template` 使用完整模板 ID，`file` 由配置和运行时标识共同解析 |
| `lifecycle.routing` | 所有流转规则集中在此。节点结果使用 `when` / `then.action`；任务事件使用带来源 `id` 的 `on` / `when` / `then.action`。固定 action ID 在 `src/actions/registry.ts` 集中声明 |
| `lifecycle.userIntents` | 用自然语言 `trigger` 描述何时处理执行中的用户请求，并用 `interactions` 声明需要补问的字段；对应动作由同节点的 `user-intent` route 决定 |

节点开始交互与执行中用户请求分开处理。用户请求只在 `trigger` 描述的场景出现时触发；模板把返工或新增任务的分类放进 `interactions`，按回答进入相应 route。适配器能展示结构化问题时用原生交互，否则把当前需要的问题合并成一条语言提示。用户已经明确回答的字段不重复询问。请求不会写入节点开始输入，也不会自动推进节点。

```yaml
lifecycle:
  userIntents:
    - id: task-change
      trigger: |
        用户在编码节点执行期间提出修改要求，且该要求可能需要返工已有任务或增加任务时触发。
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
        - id: taskBrief
          type: textarea
          label: 补充新增任务的范围或验收要求
          required: false
          when: { answers.changeKind: addition }
  routing:
    - id: implementation-task-registration
      trigger: 用户确认任务方案后登记实现任务。
      then: { action: task.register }
    - on: { event: task-ready, id: implementation-task-registration }
      then: { action: task.dispatch }
    - on: { event: user-intent, id: task-change }
      when: { answers.changeKind: rework }
      then: { action: task.rework, input: { taskIds: answers.taskIds } }
    - on: { event: user-intent, id: task-change }
      when: { answers.changeKind: addition }
      then: { action: task.create, input: { brief: answers.taskBrief } }
```

每个事件 route 的 `on.id` 都要标识其来源：`task-ready` 引用对应的 `task.register` route ID；`user-intent` 引用同节点 `lifecycle.userIntents[].id`。CLI 将任务登记来源写入 `tasks.json` 的 `sourceRouteId`，并在 `task list`、`task show` 和派发结果中返回，便于追踪任务由哪条流程声明产生。

普通 route 根据节点答案和结果执行 `node.complete`、`node.retry`、`node.rework` 或 `node.pause`。事件 route 根据 `task-ready` 或 `user-intent` 选择固定任务动作；这些 event route 不会被当成节点结果流转。任务的执行方式和并行范围仍由任务账本管理，没有 task route 的编码节点仍由任务审查状态推导完成。

对应 CLI 命令、主会话和子代理分工、安全检查点及文档更新顺序由公共 `lm-spec` 技能说明。流程模板只保留节点目标、业务要求、资源声明和需要收集的交互，不重复维护命令操作手册。

`user-explicit` 会把“等待用户明确要求完成或进入下一步”写进节点执行提示；CLI 不会独立判断自然语言是否构成授权。`all-tasks-reviewed` 则由 CLI 根据账本中的任务审查状态推导。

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

交互答案可分次提交，改变选择会清除失效答案。输入卡会把当前已激活且未回答的问题放在同一轮；依赖资源选择的问题只在选择提交后展示。DSH 适配器映射到 `ask_user_question`；Codex 适配器在根会话和当前协作模式允许时映射到 `request_user_input`，超出其单选和问题数量限制时整组语言兜底；Copilot 尚无 lm-spec 到 VS Code QuickPick 的桥接，使用语言兜底。适配器只准备工具请求，Agent 必须确认当前工具实际可用；不可用时不能声称已弹出 UI。`answers.resources` 使用 `skill:名称`、`mcp:名称`、`tool:名称` 或独占的 `all`、`none`。检查器只接收本次需求实际改动且仍存在的文件路径。排除无关改动和删除项，无法限定范围时记录未验证。不得用全仓 lint、类型检查或构建替代。`.cache/flow` 只包含可用资源，缺失诊断以 `node prompt` 为准。MCP 服务名登记不代表已连通。

## 团队配置与个人配置

项目配置分成三份，团队共享内容与本机状态各有明确位置：

| 文件 | 用途 | 是否提交 |
| --- | --- | --- |
| `.spec/config.yaml` | 团队启用的默认流程、流程资源要求与节点资源覆盖 | 是 |
| `.spec/project.yaml` | 项目文档根目录、guide/design 输出路径、命名格式、模板目录和公共变量 | 是 |
| `.spec/user.yaml` | 本机选用的 Agent、个人启用流程、MCP 配置目标，以及本机实际可用的技能和 MCP | 否 |

`user.yaml` 同名对象覆盖团队配置，对象递归合并，数组整体替换。换电脑后先执行 `lm-spec setup`；可以在向导里重新选 Agent，CLI 会按团队配置同步技能、MCP 和缓存。

```powershell
lm-spec setup             # 首次接入本机；也可用于切换 Agent
lm-spec change user       # 交互切换本机使用的流程和 Agent
lm-spec change global     # 交互切换团队默认流程与推荐 Agent
lm-spec view config       # 查看合并后的生效配置
lm-spec doctor            # 检查配置、技能、MCP 和执行环境；TTY 下可选择打开工作台
lm-spec doctor --web      # 直接启动本机 Design / 节点 / Task 工作台
lm-spec doctor --json     # 输出诊断 JSON（适用于脚本）
```

`setup` 会从远程清单获取缺失技能并安装到本机选择的位置；MCP 会先检查本机 Agent 配置，目标缺少服务时尝试迁移已有服务配置或按清单生成。目标里已有同名 MCP 时保留原配置。最终能在所选 Agent 配置中找到的 MCP 和本机存在的技能写入 `user.yaml`，供缓存过滤流程资源。`doctor` 主要按 Agent 配置中的 MCP 服务名检查，不会连接服务验证工具调用。工作台按任务账本里的 Agent 对项目分类，显示 Design、节点和 Task 状态，并每两秒刷新；项目索引保存在用户目录 `~/.lm-spec/cache/projects.json`。服务只监听本机回环地址，关闭 CLI 即停止。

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

## 本机与团队配置切换

| 场景 | 命令 | 作用 |
| --- | --- | --- |
| 首次在新电脑接入项目，或切换本机 Agent | `lm-spec setup` | 按共享配置和当前流程准备技能、MCP、本机 user.yaml 与缓存 |
| 本机需要使用不同流程或 Agent | `lm-spec change user` | 更新本机 `.spec/user.yaml`，再按个人选择准备本机资源与缓存，不改团队配置 |
| 团队需要调整默认流程、资源或推荐 Agent | `lm-spec change global` | 更新共享 `.spec/config.yaml`；实际 Agent 和明确的本机流程覆盖仍由各自 `user.yaml` 决定 |
| 把项目中的内置流程、模板升级到当前 CLI 版本 | `lm-spec upgrade [--preview]` | 更新团队启用流程的随包资源、迁移旧版本机设置并重建缓存 |
| 查看生效配置 | `lm-spec view config` | 只读查看 config、variables 与 user 合并结果 |

`change global` 的流程和资源需求写入团队配置并随项目提交；它只更新推荐 Agent，不会覆盖成员已保存的实际 Agent。成员若在 `user.yaml` 明确设置了流程，也继续沿用个人流程；没有个人覆盖的成员则继承新的团队默认。`change user` 只更新本机选择。`setup` 负责准备本机技能、MCP 与缓存，不把本机选择写回团队文件。`upgrade` 负责更新 CLI 随包资源，不负责切换流程或 Agent。

缓存由 CLI 生成，不要手工编辑。`setup`、`change user`、`change global`、`upgrade` 会重建 `.spec/.cache/config.yaml` 和启用流程缓存；手工改完共享配置后运行 `lm-spec setup` 刷新本机缓存。

## 多人协作

项目负责人 A 执行 `lm-spec init` 后，将团队配置、项目变量、流程和文档模板提交到项目仓库。个人 `user.yaml`、缓存和凭据不提交。

成员 B 拉取已有项目并安装 CLI 后，在项目根目录执行：

```powershell
lm-spec setup
lm-spec doctor
```

`setup` 先让 B 选择本机 Agent（可多选），再选择技能安装位置、MCP 接入模式和配置位置；不必修改 A 提交的 `.spec/config.yaml`。技能按清单远程获取，MCP 从本机已有 Agent 配置匹配，缺少时尝试迁移已存在的配置或按清单补齐。目标里已有同名 MCP 时保留。成功可用的资源写入 B 自己的 `.spec/user.yaml`，缓存也只在 B 的电脑生成。

B 如果要在本机使用不同流程，运行 `lm-spec change user`。该选择只写入本机 `.spec/user.yaml`，不影响团队默认流程；命令随后按个人选择重建资源清单与缓存。团队要更换默认流程或推荐 Agent，则由负责人运行 `lm-spec change global` 并提交 `.spec/config.yaml`。`agents.recommended` 是 setup 的默认建议；成员在 `user.yaml` 中的 Agent 选择优先。

## 开发一个需求

通用开发从创建需求开始，依次完成调研与确认、技术方案与确认、任务拆分和执行。各任务审查通过后，先综合审查代码，再对审查后的版本做最终验收，最后确认更新项目地图并交付。任务失败或审查不通过时，处理阻塞或按返工要求继续原会话；不能确认原会话时暂停。完整图示见 [需求研发总体流程](./DESIGN.md#61-需求研发总体流程)。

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

# 在 task.register route 声明的规划节点登记编码 task；可用 --mode 明确记录执行方式
lm-spec task add implementation --title "实现登录功能" --id task-0001 --mode inline --write-scope src/pages/login

# 按任务说明交给当前会话内联执行
lm-spec task dispatch task-0001 --manual
```

自动派发的子 Agent 要在开始和重要阶段后运行 `lm-spec task progress <任务ID> --run-id <运行ID> --message "当前进展"`。开始长时间工具调用前增加 `--tool "工具名称"`，工具返回后再回报结果；CLI 不会因工具等待时间长而将其判为未知。普通进度回报超过 2 分钟后显示“状态未知”，避免把账本中的 `running` 误当作宿主仍在运行的证据。

`lm-spec node start <code-check-node>` 会把节点标为运行中并返回本次 `runId`。DSH 有原生交接工具时，CLI 返回 `tool` 和 `arguments` 供主 Agent 调用；Copilot 则通过 `code chat --mode agent --new-window` 直接启动独立窗口，窗口收到检查指令和 `node report` 回报命令。VS Code CLI 不返回稳定 session URI，因此账本只记录 Copilot 类型和工作区。子代理结束后，主会话读取报告或账本状态：

```powershell
lm-spec task progress task-0001 --run-id RUN_ID --source host --session-id CHILD_ID --host-status running --message "DSH 子代理仍在运行"
lm-spec task progress task-0001 --run-id RUN_ID --source host --session-id CHILD_ID --host-status completed --message "DSH 子代理已完成"
```

`--host-status` 支持 `running`、`completed`、`failed` 和 `unknown`。它只更新 Agent 状态观察，不代替子代理执行 `task submit`；账本任务状态仍由 `submit`、`review` 等 CLI 命令管理。节点子代理通知也不代表节点已完成：普通 agent 节点由主 Agent 检查 outputs 后运行 `node complete`；code-check 节点由主 Agent核对审查结论后运行带本次 `runId` 的 `node complete`。

没有可用主会话通知工具的宿主使用 `lm-spec flow wait --design <标识>` 轮询账本。普通进度心跳不会唤醒它。若 `node start` 没有返回原生 `tool`/`arguments`，主 Agent 将返回的 `childPrompt`、`nodeId` 和 `runId` 交给子代理；子代理用 `lm-spec node report <node> --run-id <runId> --result-json <JSON>` 写入待核对结论，`flow wait` 返回报告后由主会话核对，再运行 `node complete <node> --run-id <runId>`。报告只更新账本，不执行 routing。默认返回等待期间变化的节点和任务；下一步动作只有在发生变化时才返回，`--full` 返回完整快照。只要仍有运行中或待确认启动的并行任务，即使另一项任务让流程整体进入 blocked，命令也会继续等待状态变化。可显式使用 `--timeout-ms <毫秒>` 设置单次等待上限（`0` 表示立即返回），或按 Ctrl+C 中断。Copilot 等没有宿主查询接口的环境仍以任务提交、节点报告/完成和最近进度回报为准；`lm-spec setup` 会安装用户级 `agentStop` hook，在账本存在未审查或未解决的任务时要求主 Agent 继续处理，包括待执行、运行中、已提交待审查、返工、阻塞和失败状态。

Copilot 用户级 hook 安装在 `%USERPROFILE%\.copilot\hooks`（或 `COPILOT_HOME/hooks`），也可运行 `lm-spec hooks install [--preview]` 单独管理。hook 配置与脚本使用独立的 lm-spec 文件，不覆盖其他 hook。Copilot hook 受宿主策略和运行环境控制；Copilot hooks 文档为 CLI 记录了连续阻止 8 次的保护上限，VS Code 的具体行为以当前宿主版本为准。hook 用于阻止常规提前结束，不能替代主 Agent 持续处理并审查；只有所有相关任务均为 `reviewed` 时才允许正常结束。

Codex 适配器通过 `codex exec --json` 派发任务，从 JSONL 事件记录 `thread_id`，返工时用 `codex exec resume` 续接该线程。Copilot、DSH 和 Codex 由独立适配器目录实现；`lm-spec doctor` 的 `adapters` 字段会列出已注册适配器能力。宿主环境不足以确认具体 Agent 时，需要由流程、项目配置或 `--agent` 明确选择。

运行中的 DSH 子代理收到返工时，`task request apply` 会返回 DSH `send_message` 调用描述，主 Agent 让子代理到安全检查点暂停；确认旧运行暂停后再执行 `task rework` 发送新 runId。Copilot 子窗口不提供稳定的会话 URI 或由 lm-spec 调用的定向消息 API：`task request apply` 自动使用账本检查点，子窗口在安全点运行 `task checkpoint --wait-for-rework`；主 Agent 用 `flow wait` 等待 `runtimeStatus=paused_for_rework`，再执行 `task rework` 登记返工 runtime。子窗口会从账本接手新 runId；如果 checkpoint 已超时退出，之后重新运行仍可接手。确认 Copilot 旧窗口已停止后可用 `task rework --session-stopped` 通过新 VS Code 窗口执行；状态不明时不能并发重派。项目的本机配置可在 `.spec/user.yaml` 设置 `agents.copilot.profile`，新窗口将使用该 VS Code profile。

任务节点的 `subagent` 资源上下文由流程节点声明生成：交接传递技能和附加资料的路径，不把文件正文重复塞进提示；Copilot 将文件作为聊天附件，Codex 原生子代理交接带文件路径，DSH 交接提示列出路径。子代理必须确认自己能读取所需文件，读不到时按 blocked 报告。MCP 服务名、工具名与节点说明也会一并传入；工具能否调用仍取决于当前 Agent 宿主配置，工具不存在时应提交 blocked，不要假装已调用。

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

审查不通过时使用 `lm-spec task review <任务ID> --rework --note "原因"`。CLI 将返工要求追加到原任务文档，保留 task ID，并在账本中记录返工 ID；再运行 `lm-spec task rework <任务ID>`。原子代理仍运行时，先让它在安全检查点运行 `lm-spec task checkpoint <任务ID> --run-id <当前运行ID>`，确认暂停后再交接。只有主 Agent 已核实原会话停止，才能加 `--session-stopped` 为同一 task 创建新 runtime 和新会话。会话状态未知时暂停，不重叠派发。`lm-spec task check` 检查当前需求的流程和产物；`lm-spec task archive` 目前只输出归档计划。

任务目录默认由 `output.design.tasksDir: tasks` 配置。返工要求追加在原 `tasks/<taskId>.md`，不创建 `reworks/` 文件；结果仍写入该 task 的结果路径。账本记录返工 ID、状态与 runtime 关联，每次运行使用独立 ID，提交时检查是否为当前运行。新 runtime 读取原任务文档中的最新返工记录。

任务的 `execution.mode` 使用 `inline`（当前会话执行）或 `subagent`（通过适配器派发给子 Agent）。流程节点在 `lifecycle.start.interactions` 中收集默认方式，并由 `task.dispatch` route 的 `input` 声明 `selection: per-task`、`default: answers.<字段>` 和 `allowed`；`task add --mode inline|subagent` 可为单项任务覆盖默认值。未指定覆盖时，派发按节点选择写入任务账本的模式执行。需要并行时，创建每个任务指定 `--parallel --write-scope src/具体目录`（多个路径用逗号分隔）；只有相互允许并行、范围不重叠且依赖已经审查通过的任务才能同时派发。修改范围需要执行者遵守，并不是文件系统权限隔离。未声明范围默认不得并行；子 Agent 能力以宿主适配器实际情况为准。

`tasks.json` 中的 `nodes` 表示阶段与门禁，`tasks` 仅表示编码任务。普通阶段用 `node complete` 登记产出，任务执行节点由所属 task 的审查结果推进。

`writeScope` 是任务计划修改的项目内文件或目录。例如 `src/pages/users/list` 与 `src/pages/users/detail` 不重叠；`src/pages/users` 与前者存在父子包含，不能同时派发。该检查不覆盖接口或数据库等非文件共享资源，需要在拆分任务时另外判断。节点与任务的关系和流程图见 [设计文档](./DESIGN.md#71-账本结构)。

按 `lm-spec task next` 选择下一步。实际派发能力取决于当前宿主与适配器。

### 代码审查、验证与返工

下面是 standard 流程的示例。每步先查看 `lm-spec task next` 并运行相应的 `node prompt`，只在用户已给出决定、证据已写入后提交。交互可分次回答，重新读取输入卡查看新增问题。

```powershell
lm-spec node complete review --result-json '{"status":"passed"}'
lm-spec node input verification --answers-json '{"validationMode":"manual"}'
# 等待人工反馈并写入本轮验收记录
lm-spec node complete verification --result-json '{"status":"partial","reason":"仅验证 Windows"}'
lm-spec node input verification-approval --answers-json '{"decision":"accept"}'
```

验收确认有三个互斥选择。`accept` 接受当前结论，`supplement` 返回验证阶段，`rework` 表示修订本次验收涉及的已审查 task。选择 `rework` 后填写要求并选中 task；CLI 将返工记录追加到原任务文档，保留 task ID 并回退到编码节点。单纯修复原确认范围内的问题不更新 `index.md`；如果要求改变了需求或方案，再先更新 `index.md`。独立新增功能走 `user-addition` / `scope-change` 请求路径并创建平铺新 task。

```powershell
# 只补测，不修改代码
lm-spec node input verification-approval --answers-json '{"decision":"supplement","reason":"补测空列表"}'

# 验收发现已登记 task 有缺陷：填写返工要求并选择 task
lm-spec node input verification-approval --answers-json '{"decision":"rework","reason":"保存后列表未刷新，需要补齐空状态和重试行为","tasks":["task-0001"]}'
# CLI 在原任务文档追加返工；按返回的 currentRework 交接同一个 task
lm-spec task rework task-0001
```

已有 task 的返工（例如编码期间用户要求修改 task-0001，或主 Agent review 不通过）：

编码期间的用户改动按当前节点文字 `trigger` 处理。Agent 根据上下文判断已有任务返工、新增任务或范围调整；只有关键信息不明确时才追问。P5 的 `accept / supplement / rework` 仍由节点验收交互处理，两者用途不同。

```powershell
# 子代理提交已有任务返工请求；主会话提出时可省略来源参数
lm-spec task request add --kind user-rework --target-task task-0001 --content "补齐权限拒绝后的提示" --source-task task-0001 --run-id RUN_ID
# 主 Agent 查看请求并写入原任务文档
lm-spec task request list
lm-spec task request apply request-<UUID>
```

`task request apply` 会把用户返工追加到原任务说明，并更新 `tasks.json` 的返工状态。正在运行的子代理不会被 CLI 强制停止：它需要在安全检查点运行 `lm-spec task checkpoint task-0001 --run-id <当前运行ID>`，保存进度并确认暂停；随后主 Agent 用 `lm-spec task rework task-0001` 交接原会话。会话已停止时，主 Agent 先核对工作区和结果，再显式使用 `lm-spec task rework task-0001 --session-stopped` 创建新会话。该选项不用于“状态不明”或仍在运行的会话。

在编码阶段，主 Agent 可直接暂存用户请求；子代理可附来源 task 和运行 ID 转交请求。先更新 `index.md`，再用 `task add --request` 生成任务文档并追加账本：

```powershell
lm-spec task request add --kind user-addition --content "增加登录历史查询" --node implementation
lm-spec task request list
# 更新 docs/design/<design>/index.md
lm-spec task add implementation --request request-<UUID> --title "增加登录历史查询"
```

独立新增需求或调整范围继续使用新 task：

```powershell
lm-spec task request add --kind user-addition --content "增加登录历史查询" --node implementation --source-task task-0001 --run-id RUN_ID
```

`task add --request` 会生成新的任务文档、追加一条带 `origin` 的平铺 task，并沿用该节点已选或来源 task 的执行方式。若为 `subagent`，主 Agent 派发到新会话；不续接提交请求的旧会话。原 task 仍运行时，CLI 不会自动取消它。已有 task 的 `user-rework` 使用 `task request apply`，不会创建新 task。

`code-check` 不生成审查文件。子代理模式先运行 `node start` 并保存 `runId`。有宿主通知 API 时，主会话收到子代理状态后核对，再运行 `node complete`；没有通知 API 时，子代理运行 `node report` 把结论写到账本，主会话用 `flow wait` 等待报告、核对后运行 `node complete`。`node report` 只更新账本，不触发 routing；只有主会话 `node complete` 才提交节点结论。审查或验证发现代码问题时，用 `--result-json '{"status":"failed","tasks":["task-0001"],"reason":"保存后列表未刷新"}'` 提交。CLI 将返工要求追加到被选 task 的原任务文档，重置相关下游阶段并保留历史。运行中的原会话在安全检查点暂停后续接；确认停止后显式用 `--session-stopped` 建立新 runtime。修订后重新提交并审查任务，再更新证据和重新验收。缺少环境时提交 `blocked` 及原因，处理后用 `lm-spec node input <节点> --answers-json '{}'` 恢复，再查询状态。

项目地图先运行 `guide preview`。得到用户许可后使用 `task confirm guide-approval --note "同意更新"`，再运行 `guide apply --design <需求标识>`。最后写入 README，并完成交付摘要和交付确认。前端流程使用 `p6-guide-approval` 和 `p6-delivery`。

### code-check 资源与中断恢复

node start 会先准备输入和资源交接，再把节点标为 running。准备失败时节点保持 ready。交接携带节点声明的技能文件路径和 MCP 服务、工具说明；技能正文由子代理按路径读取，MCP 是否可调用仍由宿主配置决定。

子代理模式必须先 node start 并保存 runId，不能从 ready 直接 complete。有通知 API 时主会话核对通知结果后 complete；没有通知 API 时子代理 report，主会话通过 flow wait 观察账本，再核对并 complete。flow wait 的快照会显示运行中节点的 runId。

如果子代理会话中断，只有确认宿主会话已停止后才运行 node abort <node> --run-id <id> --reason "..." --session-stopped。节点会被标为 blocked；接着运行 node input <node> --answers-json '{}' 使其回到 ready，然后重新 start。不能确认会话已停止时不要 abort 或重派；已有报告时应核对并 complete，不要丢弃报告。

人工确认被拒绝后，需求流程结束，状态为 rejected，不解锁下游，也不返回 nextActions。这个账本状态不会替宿主停止已经运行的独立子会话；如需停止，主 Agent 需按宿主能力处理。要继续时由用户另行发起需求或明确修改流程。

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
| `lm-spec setup [--agents ...] [--preview]` | 初始化或切换本机 Agent，补齐技能与 MCP 并重建缓存 |
| `lm-spec change user [--flows ...] [--agents ...]` | 切换本机流程和 Agent，只更新 user.yaml 并刷新本机资源与缓存 |
| `lm-spec change global [--flows ...] [--agent ...]` | 切换团队流程与推荐 Agent，更新共享 config.yaml 并刷新本机资源与缓存 |
| `lm-spec upgrade [--preview]` | 同步当前 CLI 的内置流程和文档模板，并重建缓存 |
| `lm-spec view config` | 查看合并后的生效配置 |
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
| `lm-spec task status [--full]` | 查看需求流程状态；`--full` 附加运行中任务活动和启动详情 |
| `lm-spec task next` | 查看可执行节点 |
| `lm-spec task confirm` | 通过流程确认点 |
| `lm-spec task reject` | 拒绝流程确认点 |
| `lm-spec task check` | 检查流程状态和产物 |
| `lm-spec task archive` | 查看归档计划，当前不自动移动文件 |
| `lm-spec task add` | 在编码节点登记任务；`--request` 把暂存的用户追加要求创建为新的平铺 task |
| `lm-spec task request add|list|reject` | 暂存、查看或拒绝用户返工/新增/范围调整请求；子代理请求附来源 task 和 runId |
| `lm-spec node prompt <node>` / `lm-spec node prompt --next` | 输出指定节点，或唯一可处理节点的完整输入卡 |
| `lm-spec node input <node> --answers-json <JSON> [--prompt] [--full]` | 保存当前轮次回答；`--prompt` 附带更新后的节点卡，`--full` 回显完整答案和下一步 |
| `lm-spec node start <code-check-node>` | 准备资源交接并启动子代理检查节点，返回本次 runId |
| `lm-spec node report <code-check-node> --run-id <id> --result-json <JSON>` | 写入待主会话核对的子代理报告 |
| `lm-spec node abort <code-check-node> --run-id <id> --reason <text> --session-stopped` | 确认子代理停止后解除运行状态，供恢复重试 |
| `lm-spec node complete <node> [--result-json <JSON>]` | 校验产物并处理业务结论 |
| `lm-spec task list [--full]` | 查看子任务列表；`--full` 附加运行状态和会话详情 |
| `lm-spec task show` | 查看单个任务和执行说明 |
| `lm-spec task dispatch` | 将任务派发到宿主或交给主会话内联执行 |
| `lm-spec task progress` | 回报 Agent 进度，或同步宿主查询到的子代理状态 |
| `lm-spec flow wait [--full]` | 等待账本变化或新用户请求；默认返回变化项，`--full` 返回完整快照 |
| `lm-spec task reset` | 经明确请求后将指定的非终态任务重置为 pending，并保留历史 |
| `lm-spec task submit` | 提交任务结论和产物 |
| `lm-spec task review` | 审查任务，通过或要求返工 |
| `lm-spec task checkpoint` | 子代理在安全检查点确认是否需要暂停处理返工 |
| `lm-spec task rework <taskId> [--session-stopped]` | 交接返工；已核实旧会话停止后创建新会话 |
| `lm-spec task request add|apply|list|reject` | 暂存、查看或处理用户返工与新任务请求 |
| `lm-spec task resume` | 补齐阻塞条件后恢复任务 |
| `lm-spec guide preview` | 预览项目地图文档变更 |
| `lm-spec guide apply` | 写入已确认的项目地图文档 |
| `lm-spec runtime` | 前台启动流程运行进程 |
| `lm-spec runtime stop` | 停止当前工作区的运行进程 |
| `lm-spec hooks install` | 安装用户级 Copilot agentStop 门禁；支持 `--preview` |

`lm-spec clean` 会删除项目 `.spec` 和 lm-spec 管理内容；公共 `lm-spec` 技能可能被其他项目共用，清理前先执行 `lm-spec clean --preview` 查看预览，或使用 `--keep-shared` 保留公共技能。更多参数可运行 `lm-spec <命令> --help`。

## 发布

维护者需要有 npm 账号及 `lm-spec` 包的发布权限，并按账号设置完成二次验证。发布前可用 `npm pack --dry-run` 检查包内容；`npm publish` 会运行项目配置的发布前检查。
