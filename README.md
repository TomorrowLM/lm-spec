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

## 团队配置与个人配置

`.spec/config.yaml` 保存团队默认流程、文档路径、资源清单和各节点资源。`.spec/user.yaml` 保存个人覆盖；同名对象递归合并，列表整体替换，未填写的配置沿用团队值。

```powershell
lm-spec config user   # 交互设置个人资源选择和写入位置
lm-spec view config   # 查看合并后的生效配置
lm-spec doctor        # 检查配置、技能、MCP 和执行环境
```

已初始化的项目缺少 `user.yaml` 时，`config user` 在用户确认保存后创建它。`doctor` 会列出资源状态和检查过的位置；它对本地 MCP 的检测主要依据配置文件中的服务名。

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
| 修改个人 `user.yaml` 或准备本机资源 | `lm-spec update user` | 按合并配置补齐本机资源并重建缓存 |
| 编辑配置或流程后执行完整同步 | `lm-spec update` | 先以流程模板为来源同步团队节点资源，再按合并配置同步本机资源并重建缓存 |
| 首次在本机接入已有项目 | `lm-spec setup` | 与完整 `update` 执行同一流程：先以流程模板为来源同步团队节点资源，再同步本机资源和缓存 |
| 查看完整更新计划 | `lm-spec view update` | 预览更新，不写入配置或安装资源 |

`update` 适合日常修改后的完整同步；如果直接修改的是团队 `config.yaml` 中的节点资源，应先运行 `lm-spec update config`，再按需运行 `lm-spec update`。修改个人 `user.yaml` 后可使用 `lm-spec update user`。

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

`setup` 会同步流程资源索引、补齐配置中的本机技能和可自动配置的 MCP、更新公共 `lm-spec` 技能并重建缓存。已有同名 MCP 配置保留；缺少凭据或无法自动生成的配置会给出提示。

B 需要使用不同资源或安装位置时，执行 `lm-spec config user` 保存个人偏好，再执行 `lm-spec update user` 应用。个人覆盖不会反向写入团队配置和流程模板。

## 开发一个需求

以下以 `standard` 流程和手动执行为例。命令在项目根目录运行；如有多个需求，使用 `--change` 指定创建命令输出的需求目录名。

```powershell
# 创建需求；输出包含需求目录和账本路径
lm-spec task start login --title "登录功能" --flow standard

# 查看流程状态及可执行节点
lm-spec task status
lm-spec task next

# 为当前就绪的调研节点添加任务
lm-spec task add discovery --title "调研登录需求" --id task-discovery

# 生成任务简报，交给当前会话手动执行
lm-spec task dispatch task-discovery --manual
```

派发后，按简报完成节点要求，填写结果文件和节点声明的产出文件。`succeeded` 要求结果文件存在且非空，并满足节点的产出要求。

```powershell
lm-spec task submit task-discovery --status succeeded --summary "已完成需求调研"
lm-spec task review task-discovery --pass --note "已核对调研结果"
lm-spec task status
```

到达确认节点时，由用户或主 Agent 在确认后执行：

```powershell
lm-spec task confirm discovery-approval --note "需求范围已确认"
```

审查不通过时使用 `lm-spec task review <任务ID> --rework --note "原因"` 生成返工记录；再使用 `lm-spec task rework <任务ID>` 继续。不能确认原会话可续接时会暂停并提示。`lm-spec task check` 检查当前需求的流程和产物；`lm-spec task archive` 目前只输出归档计划。

实际可执行节点、任务和确认点以所选流程、当前账本状态与 `lm-spec task next` 的输出为准。Copilot、DSH 的自动派发还取决于当前宿主和适配器是否可用。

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
| `lm-spec setup` | 首次接入已有项目；与完整 `update` 执行同一流程 |
| `lm-spec update` | 编辑配置或流程后执行完整同步；先以流程模板同步团队节点资源，再同步本机资源和缓存 |
| `lm-spec update config` | 将团队节点资源配置同步到流程模板 |
| `lm-spec update template` | 将流程模板中的节点资源同步到团队配置 |
| `lm-spec update user` | 按生效配置同步本机资源和缓存 |
| `lm-spec view config` | 查看合并后的生效配置 |
| `lm-spec view update` | 预览完整更新 |
| `lm-spec view catalog` | 查看技能和 MCP 来源清单 |
| `lm-spec view agents` | 查看 Agent 和配置位置 |
| `lm-spec view credentials` | 查看凭据状态，不显示凭据值 |
| `lm-spec doctor` | 检查项目配置、资源和执行环境 |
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
| `lm-spec task add` | 添加子任务 |
| `lm-spec task list` | 查看子任务列表 |
| `lm-spec task show` | 查看单个子任务和简报 |
| `lm-spec task dispatch` | 派发任务或生成手动执行简报 |
| `lm-spec task submit` | 提交任务结论和产物 |
| `lm-spec task review` | 审查任务，通过或要求返工 |
| `lm-spec task rework` | 继续执行返工 |
| `lm-spec task resume` | 补齐阻塞条件后恢复任务 |
| `lm-spec feature preview` | 预览长期功能说明变更 |
| `lm-spec feature apply` | 写入已预览的功能说明 |
| `lm-spec runtime` | 前台启动流程运行进程 |
| `lm-spec runtime stop` | 停止当前工作区的运行进程 |

`lm-spec clean` 会删除项目 `.spec` 和 lm-spec 管理内容；公共 `lm-spec` 技能可能被其他项目共用，清理前先执行 `lm-spec clean --preview` 查看预览，或使用 `--keep-shared` 保留公共技能。更多参数可运行 `lm-spec <命令> --help`。

## 发布

维护者需要有 npm 账号及 `lm-spec` 包的发布权限，并按账号设置完成二次验证。发布前可用 `npm pack --dry-run` 检查包内容；`npm publish` 会运行项目配置的发布前检查。
