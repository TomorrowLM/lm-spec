---
name: lm-spec
description: 使用 lm-spec 流程完成需求、方案、任务、验收与返工；直接读取 .spec/.cache/config 与 .spec/.cache/flow。
---

# lm-spec 流程技能

本项目已确认的配置：启用流程 {flows}，默认流程 {defaultFlow}，文档根目录 {docsRoot}，功能说明{featuresModeLabel}。{resourceLine}

## 配置怎么读

`.spec/.cache/config.yaml` 是 CLI 合并后的生效配置；`.spec/.cache/flow/<flow>.yaml` 是对应流程的执行模板，已按合并配置中的 `resources.skills` 与 `resources.mcps` 过滤节点声明。**Agent 优先读这两个缓存文件，不要自己合并 config/user，也不要再按原始 flow 推断可用资源。** 只在缓存缺失、需要复核生成过程或修改配置时，才回读 `.spec/config.yaml` 与 `.spec/user.yaml`；需要重新生成缓存时运行 `lm-spec update user`。`lm-spec task dispatch` 生成的任务简报已带齐该任务的产出路径与资源声明，执行任务时按简报即可。

节点配置位于 `flowResources.<流程>.nodes.<节点>`。个人配置按节点和字段覆盖团队值，列表整体替换；节点的 `resourceInstructions` 与生效技能或 MCP 绑定，资源移除后不再执行其专属指令。节点通用 `instructions` 始终保留任务目标。

团队修改流程模板后执行 `lm-spec update template`；修改团队节点资源配置后执行 `lm-spec update config`。两者用 `.spec/sync-baseline.json` 检测节点冲突，该文件与团队配置一起提交；冲突时先核对配置和模板，不能擅自覆盖。个人 `user.yaml` 变更用 `lm-spec update user` 更新缓存和本机资源。

**占位符怎么解析**：整个合并配置 YAML 就是变量空间——花括号里写配置路径即可取值，如 `output.root` → `docs`、`output.features.dir` → `pages`（外面套花括号引用），功能说明目录就是两者拼接。`pagePath`、`taskId` 等无点占位符按上下文（页面路径、当前任务）代入。dispatch 简报和 `.spec/.cache/flow` 中这些占位符通常已被 CLI 展开为实际路径；仍残留时按路径查缓存 config 取值，或运行 `lm-spec view config` 查看生效值。

## MCP 怎么用

看合并配置的 `resources.mcpMode`：

- `local`（默认）：MCP 服务由宿主自己配置，按宿主原有工具名直接调用；缺失时按 doctor 提示补齐宿主配置（`lm-spec update user`）。
- `gateway`：宿主只配一条 `lm-spec` 聚合网关服务，所有 MCP 工具经网关取得，工具名为 `服务名__工具名`。其他技能提到的裸工具名按此规则加前缀：如技能说 lm-swagger 的 `get_swagger_mcp`，实际调 `lm-swagger__get_swagger_mcp`。凭据缺失的服务会保留 `<服务>__status` 工具并说明修复命令（`lm-spec login <服务>`，用户级凭据全项目共用）；不要把凭据写进项目文件或宿主配置。

多人协作：clone 项目后先执行 `lm-spec setup`——按生效配置补齐技能，自动注入并更新公共 `lm-spec` 技能；local 模式把可自动配置的缺失 MCP 写到 `resources.mcpTargets`，已有配置不覆盖，需凭据或不支持自动配置的服务给出指引；Copilot 用户级目标会覆盖本机默认 profile 和所有已存在的 VS Code profiles；gateway 模式写入聚合网关并提示缺凭据。完成后缓存自动重建并返回资源状态。

## 使用步骤

0. **确认 CLI 并检查 npm 更新**：先运行 `npm ls --global lm-spec --depth=0`，确认 CLI 已安装并识别安装方式；再运行 `npm view lm-spec version --registry=https://registry.npmjs.org` 获取 npm 公共仓库的最新版本。若 `npm ls` 显示 `->` 和本地路径，表示 CLI 链接到源码：保留源码运行方式，不要建议切换或覆盖为 npm 包。若是 npm 全局安装，比较已安装版本与最新版本；发现更新时告知当前版本、最新版本和命令 `npm install --global lm-spec@latest --registry=https://registry.npmjs.org`，不要自行安装。用户选择更新时，等用户完成后再继续；用户选择暂不更新时，可继续并说明仍使用旧版本。若查询 npm 失败，说明无法确认最新版本，不猜版本、不阻塞流程。CLI 未安装时，提示安装（需 Node ≥ 24.9）：`npm install --global lm-spec`；安装后在项目根执行 `lm-spec setup`——按配置同步技能与 MCP、自动更新公共 `lm-spec` 技能，并重建缓存后继续下面的步骤。
1. 需要确认生效的流程、默认流程、文档目录或资源声明时，先读 `.spec/.cache/config.yaml` 与 `.spec/.cache/flow/<flow>.yaml`；缓存缺失时运行 `lm-spec update user` 重建，不要手工编辑 `.spec/.cache`。
2. 需求开发先建 change：`lm-spec task start <slug> --title "..." --flow <flow>`（省略 `--flow` 时使用 {defaultFlow}）；已有 change 用 `lm-spec task status` 查看状态。
3. 按当前节点要求读取技能、MCP 与上游产物；缺失的必需资源按 blocked 回传，不编造资料。
4. 派发或执行任务用 `lm-spec task dispatch <taskId>`；完成后必须回写结构化结论：`lm-spec task submit <taskId> --status succeeded|blocked|failed --summary "..."`。
5. 结果文件必须存在且非空；节点声明 outputs 时逐项核对，产出落在 {docsRoot} 下。
6. 验收不通过用 `lm-spec task review <taskId> --rework --note "..."`；返工按原任务迭代，文档中记录尝试历史。
7. **账本只能经 CLI 改**：`tasks.json` 的状态、结论、审查记录一律由 submit/review/confirm 等命令写入，任何情况下不得手工编辑——submit 因环境受限（如沙箱禁止 shell）跑不了时，把情况写进结果文件并在会话里报告 blocked，交主 Agent 处理；自己改账本伪造 completed/reviewed 属违规。reviewed 只能由主 Agent 审查后给出。
8. 需求涉及页面时（任何流程），在页面注册表登记：位置与条目格式读合并配置 `output.features.registry`（file 相对功能说明目录，entry 为骨架，children 同结构递归），design 数组关联本次需求目录；纯后端/插件/工具类需求不涉及页面则跳过。

## 文档怎么写（单一事实源）

同一事实只在一个文件里完整记录，其他文件写一行结论加相对路径引用，不复述内容：

- 需求背景、范围、验收标准 → 需求入口 `index.md`；方案文档引用它，不重抄范围。
- 技术方案与任务拆分 → `spec/`；这是设计文档目录，不放临时素材。
- 原始证据（命令输出、核对表、截图说明）→ `evidence/`；verification 与 review 节点的事实写在这里。
- 任务结论 → `results/<taskId>.md`：一两行结论 + 指向 evidence/ 或产出的引用即可，不复制证据正文。
- 功能说明正文用 `feature preview --content "..."` 直传，正式产物只在功能说明目录；不落中间素材文件。内容过长必须走 `--file` 时，用完即删。

## 边界

- 不改 `.spec` 配置和流程 YAML，除非需求明确要求；init 会重写团队默认 `config.yaml`，新格式 `user.yaml`、已有流程副本与模板不覆盖。
- 需要用户确认的节点先确认再继续。
- 无法确认的事实标注为未验证，不替换为猜测。
