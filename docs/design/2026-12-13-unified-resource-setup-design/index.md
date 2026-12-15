# 统一本机资源初始化与团队/个人流程切换

- 流程：standard
- 需求级别：full

## 目标

简化团队项目初始化后的个人接入流程。成员 B 运行一个初始化命令，选择本机 Agent，按项目需求准备技能与 MCP，并把本机实际可用资源记录到个人配置。个人可以覆盖本机流程和 Agent；团队负责人可以更新共享默认流程、资源需求和推荐 Agent。

## 当前问题

- 本机资源准备分散在 `setup`、`update` 和 `config user` 中。
- Agent 选择及 MCP 目标属于个人环境，目前部分配置仍出现在团队 `config.yaml`。
- 输出目录和命名规则与流程资源需求混在团队配置中。
- 本机可用资源、项目默认需求和个人流程选择需要有明确分层。

## 已确认决策

1. `lm-spec setup` 是成员 B 本机初始化与资源补齐的唯一入口；旧 `update`（含 `config/template/user`）及 `config user` 命令并入或移除。
2. `setup` 读取团队默认资源需求，允许选择一个或多个本机 Agent；重复运行时用当前个人选择作为默认值，用户可改选以切换 Agent。缺少的技能按资源安装位置从远端获取。已有 MCP 配置可以复制到所选 Agent 的配置中，源配置保留。
3. `.spec/config.yaml` 记录团队默认流程、文档模式及默认资源需求；不记录本机已安装状态或个人 Agent 选择。
4. `.spec/user.yaml` 记录本机 Agent、Agent MCP 配置目标、个人流程选择及本机实际可用的技能和 MCP；个人选择不提交到团队仓库。
5. 新增 `.spec/project.yaml` 承载团队共用的项目变量、输出目录/命名规则及模板目录。流程中的 `{output.*}` 占位符沿用现有命名。
6. `lm-spec change user` 使用交互向导，把本机流程和 Agent 选择保存在 `user.yaml`，随后按个人选择同步资源与缓存；不改 `.spec/config.yaml`。`lm-spec change global` 更新共享 config 中的默认流程、所需资源和 `agents.recommended`；内置流程副本首次启用时复制到 `.spec/flows/`，已有项目流程不覆盖。已存在的个人流程或 Agent 选择继续覆盖团队默认值。
7. `agents.recommended` 只是团队建议。用户未在 `user.yaml` 选择 Agent 时，`setup` 用它作为默认选择；用户已选 Agent 时保持个人选择。
8. `lm-spec init` 与 `lm-spec upgrade` 保持独立：前者初始化项目，后者同步 CLI 随包提供的项目内置资源。

## 验收标准

- B 只需运行 `lm-spec setup`，即可完成 Agent 选择、技能检测/安装、MCP 检测/接入、user 资源记录及缓存重建。
- 再次运行 `setup` 可以切换 Agent；新选择写入 `user.yaml`，已有 Agent 配置和 MCP 源配置保留。
- MCP 从另一个已识别 Agent 配置复制时不删除、不覆盖来源配置；目标已有同名服务时保留目标现有配置并报告。
- 本机缺少的资源不写入 `user.yaml` 的可用清单，也不进入执行缓存；团队 config 和内置流程模板不因 B 的本机状态而改变。
- `change user` 只更新本机偏好并按个人选择重建缓存；`change global` 更新团队默认流程、资源清单和推荐 Agent，并保留已存在的个人覆盖。
- 全局切换选择缺少项目副本的内置流程时，将模板复制到 `.spec/flows/`；已有项目自定义内容不得覆盖。
- `setup` 无个人 Agent 选择时使用 `agents.recommended`；存在个人选择时个人选择优先。
- `taskSplit` 节点输入卡可显示含 `{taskId}` 的结果路径模式；无需在任务创建前猜测 taskId，也不阻塞节点输入卡生成。
- 配置加载合并 `project.yaml`、团队 `config.yaml` 和个人 `user.yaml`，支持现有 `{output.*}` 路径占位符。
- 删除旧资源配置命令及其帮助、README、公共 `lm-spec` 技能中的旧用法；保留 `init`、`upgrade`、`doctor` 和查看配置命令。

## 边界

- 不改变 Agent 公共能力注册表 `assets/agents.yaml` 的职责。
- 不修改内置流程模板的默认内容。
- 不删除本机技能目录或原 Agent MCP 配置；MCP 服务连接和工具调用能力仍以宿主实际运行结果为准。
- 不处理工作区中与本需求无关的既有未提交修改。

## 技术方案与实施计划

### 配置职责与合并

- `.spec/project.yaml` 保存项目共用的 `variables`、`output` 和模板目录；新增项目初始化时复制内置默认文件，升级时只补齐缺失默认键并保留项目值。
- `.spec/config.yaml` 保留团队默认的启用流程、默认流程、功能说明模式及默认资源需求/节点资源映射；移除 Agent 选择和 MCP 宿主目标。
- `.spec/user.yaml` 保存个人流程覆盖、所选 Agent、Agent 的 MCP 配置位置/profile、MCP 接入方式及本机实际可用资源；安装位置按个人选择保存，可继承团队默认值。
- 生效配置按“内置默认 → 项目 variables → 团队 config → 个人 user”合并。`project.yaml` 的 `output.*` 继续作为流程路径占位符命名空间；缓存输出合并后的配置。

### 命令与执行

1. `lm-spec setup` 成为唯一的本机初始化/补齐入口：交互选择 Agent 与配置目标，读取当前个人流程和团队资源需求，检查技能与 MCP；缺少技能按目标目录远端安装；发现其他 Agent 已有 MCP 时复制到目标并保留来源，目标同名配置不覆盖；无法安全迁移或自动配置的资源明确报告。随后只更新 `user.yaml` 的本机可用清单及缓存。
2. 新增 `lm-spec change user` 与 `lm-spec change global`。前者只保存本机流程和 Agent 选择到 `user.yaml`，再复用 setup 刷新本机资源和缓存；后者更新团队 `config.yaml` 的流程、默认流程、资源需求和推荐 Agent，并复制缺少的内置流程副本，保留已有项目模板和个人覆盖，再运行 setup 刷新本机状态。
3. 删除 `lm-spec update`（含 `config/template/user`）、`lm-spec config user` 与 `lm-spec view update` 路由和帮助；保留 `init`、`setup`、`upgrade`、`doctor` 与只读配置查看。
4. `lm-spec init` 生成 `project.yaml`，继续写团队默认流程与需求；机器 Agent 选择和目标配置写入 `user.yaml`，不再写进团队 config。`upgrade` 同步内置默认变量时采用补默认键策略，保留用户编辑。

### 主要改动位置

- `src/project/config/`：读取并验证 `project.yaml`，合并 user 流程覆盖，按个人启用流程加载并生成缓存。
- `src/nodes/prompt.ts`：任务拆分节点输出路径中的 `{taskId}` 作为模式保留显示。
- `src/project/init/` 与 `assets/`：默认变量文件、config/user 文档生成和 init 预览写入。
- `src/cli/commands/project.ts`、`src/cli/commands/user.ts`、`src/cli/commands/flow.ts`、`src/cli/index.ts`：setup 向导、流程切换、旧配置命令删除及 CLI 帮助。
- `src/resources/agents/`、`src/mcp/config/`、`src/resources/probe.ts`：按所选 Agent 探测 MCP 源配置并进行格式转换；无法安全转换时不写入目标。
- `src/project/upgrade.ts`：补齐内置 variables 默认项。
- `assets/skills/lm-spec/SKILL.md`、`README.md`、`DESIGN.md`：同步命令、配置职责、个人切换与资源行为说明。

### 验收与风险

- 检查 YAML 分层合并、变量占位符解析、个人流程覆盖及缓存中停用流程清理。
- 检查技能安装目标、已存在技能不覆盖、MCP 跨 Agent 复制（JSON/TOML/DSH）、目标同名不覆盖、来源保留、无法安全转换时跳过。
- 检查 change user 不修改 config；change global 更新团队 config、保留现存个人流程与 Agent，并在缺少项目副本时复制内置流程且不覆盖已有文件；setup 以团队推荐 Agent 填充本机空选择。
- 检查 CLI 帮助与公共技能不再引用已删除命令。
- MCP 不同 Agent 格式不能表达相同字段时，不丢字段写入；标记为需人工配置。MCP 是否能实际连接仍由宿主决定。
