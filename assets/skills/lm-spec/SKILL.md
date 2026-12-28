---
name: lm-spec
description: 使用 lm-spec 流程完成需求、方案、编码任务、验收与返工；直接读取 .spec/.cache/config 与 .spec/.cache/flow。
---

# lm-spec 流程技能

这是公共技能，不保存任何项目的流程、路径或资源快照。每次在当前项目中读取生效配置，按当前项目的流程执行。

## 配置怎么读

项目配置分三层：`.spec/config.yaml` 保存团队默认流程和资源要求；`.spec/project.yaml` 保存项目输出路径、命名、文档模板目录和公共变量；`.spec/user.yaml` 保存本机 Agent、个人流程选择、技能/MCP 配置目标及本机实际可用资源。`.spec/.cache/config.yaml` 是当前项目合并后的生效配置；`.spec/.cache/flow/<flow>.yaml` 是对应流程的执行模板，已按本机可用的 `resources.skills` 与 `resources.mcps` 过滤节点声明。**优先读当前项目的这两个缓存文件，不要自己合并三层配置，也不要从其他项目的公共技能快照推断配置。** 缓存缺失或团队配置、项目配置、流程模板、本机资源有变更时运行 `lm-spec setup`；复核来源时再回读三层输入文件。任务说明在 `task add` 时创建，`dispatch` 读取已有文件，不覆盖用户修改。

节点配置位于 `flowResources.<流程>.nodes.<节点>`。个人配置按节点和字段覆盖团队值，列表整体替换；节点的 `resourceInstructions` 与生效技能或 MCP 绑定，资源移除后不再执行其专属指令。

流程节点的通用 `instructions` 只描述该节点的业务目标、领域规则、判断标准和内容要求。CLI 命令、`tasks.json` 读写、任务登记/派发/提交/审查、会话协调、缓存同步、路径展开与节点状态写入，按本技能和流程结构化字段执行；不要要求节点业务指令重复说明这些 lm-spec 操作。只执行当前 `.spec/.cache/flow` 实际声明的节点行为；声明或技能未定义的动作不得自行补造。产物只写入节点 `outputs` 声明的文件，不另建未声明的计划或验收文档。

节点产物文件地址统一写在流程 YAML 的 `outputs[].file`，需要文档骨架时再配 `outputs[].template`。文件地址直接由 `output` 配置字段组成，如 `{output.root}/{output.design.dir}/{output.design.folder}/{output.design.entry}`；CLI 生成缓存时展开项目配置，需求日期、标识及任务编号等运行期变量留到执行时解析。输出声明不要使用 `{designDir}`、`{featuresDir}` 等 CLI 运行期别名。不要在节点上另写 `evidence` 或 `targets` 文件路径；`docApplied` 记录项目指南同步节点实际写入的 README 路径。

团队调整节点行为时，直接编辑 `.spec/flows/<flow>.yaml`；调整团队节点资源映射时，编辑 `.spec/config.yaml` 中对应的 `flowResources.<flow>.nodes.<node>`。团队文件由团队成员审阅并提交。修改团队默认流程、资源需求或推荐 Agent 时运行 `lm-spec change global`；选择内置流程会复制模板供团队定制，已有项目模板不覆盖。`agents.recommended` 只是 setup 的默认建议，成员在个人 `user.yaml` 中选择的 Agent 优先。改完后该命令会按当前机器配置刷新本机资源和缓存。个人切换流程或 Agent 用 `lm-spec change user`，它只更新本机 `.spec/user.yaml` 并同步本机资源与缓存，不影响团队默认。单独运行 `lm-spec setup` 用于首次配置或重新准备本机环境，不写团队配置。`lm-spec upgrade` 用于更新 CLI 随包提供的团队流程/文档模板资源；旧项目中的本机 Agent、MCP 目标和安装偏好会迁移到 `user.yaml`。

**占位符怎么解析**：整个合并配置 YAML 就是变量空间——花括号里写配置路径即可取值，如 `output.root` → `docs`、`output.guide.dir` → `guide`。guide 文件路径由 `{output.root}` 与 `output.guide.*` 配置组成；`capability`、`scenario` 字段中的 `{capability}` 和 `{scenario}` 在选择具体文档名时替换。`taskId` 等无点占位符按当前需求或任务上下文代入。dispatch 简报和 `.spec/.cache/flow` 中配置占位符通常已被 CLI 展开为实际路径；仍残留时按路径查缓存 config 取值，或运行 `lm-spec view config` 查看生效值。

## MCP 怎么用

看合并配置的 `resources.mcpMode`：

- `local`（默认）：MCP 服务由宿主自己配置，按宿主原有工具名直接调用；缺失时运行 `lm-spec setup`，CLI 按 `.spec/user.yaml` 的 `resources.mcpTargets` 尝试迁移或补齐配置。
- `gateway`：宿主只配一条 `lm-spec` 聚合网关服务，所有 MCP 工具经网关取得，工具名为 `服务名__工具名`。其他技能提到的裸工具名按此规则加前缀：如技能说 lm-swagger 的 `get_swagger_mcp`，实际调 `lm-swagger__get_swagger_mcp`。凭据缺失的服务会保留 `<服务>__status` 工具并说明修复命令（`lm-spec login <服务>`，用户级凭据全项目共用）；不要把凭据写进项目文件或宿主配置。

多人协作：clone 项目后先执行 `lm-spec setup`。CLI 让成员选择本机 Agent、技能安装位置、MCP 接入模式和配置目标；若 `user.yaml` 尚未选择 Agent，会用团队 `config.yaml` 的 `agents.recommended` 作为默认项。随后按团队配置及本机启用流程的节点声明补装技能、配置 MCP，并自动同步公共 `lm-spec` 技能。它也会安装用户级 Copilot `agentStop` hook。该 hook 在账本存在非 `reviewed` 任务时阻止主会话结束，覆盖待执行、运行中、已提交待审查、返工、阻塞和失败状态，并要求继续处理。安装位置为 `%USERPROFILE%\.copilot\hooks`（或 `COPILOT_HOME/hooks`）；`lm-spec hooks install --preview` 可预览单独安装动作。技能安装后按项目与公共 `.agents/skills/<name>/SKILL.md` 检查；MCP 只按 `.spec/user.yaml` 的 `resources.mcpTargets` 中所选 Agent 配置是否存在同名服务判断，不连接服务或验证工具调用。已有 MCP 配置不覆盖；需要凭据或不能自动配置的资源会提示。Copilot 用户级目标会向本机所有 VS Code profiles 补齐缺失服务；gateway 模式写入聚合网关。setup 将本机实际可用的技能、MCP 写入 `.spec/user.yaml` 的 `resources.skills/mcps`，然后重建缓存。`.spec/user.yaml` 可设置 `agents.copilot.profile`，让本机派发使用指定 VS Code profile；profile 名称与自定义模型选择属于本机设置，不应写入团队共享配置。只有这些本机可用资源进入合并缓存与执行模板；团队配置和源流程声明不因某台机器缺少资源而改写。更换 Agent、安装位置或 MCP 目标时重新运行 `lm-spec setup`；切换本机流程或 Agent 用 `lm-spec change user`，切换团队默认用 `lm-spec change global`。

## 使用步骤

### 在聊天窗展示节点输入

节点进入时运行 `lm-spec node prompt <node> --design <需求标识>`，读取完整执行上下文，并按节点的可选 `presentation` 字段决定聊天展示。该字段只控制面向用户的展示，不裁剪 Agent 执行所需的提示内容，也不影响节点产物和账本：

- 未设置或 `auto`：`agent` 节点在聊天窗展示完整执行卡一次；`human` 节点只展示 `interactions` 定义的当前问题和选项，必要时补充上游结论；`action` 节点展示操作预览、确认点和实际结果。
- `compact`：聊天窗简要说明节点名称和目标，不粘贴完整执行卡；Agent 仍须按卡片中的完整指令、输入、资源和产出要求工作。`human` 问题和选项、`action` 必要预览与确认不能隐藏。
- `full`：首次进入时展示完整执行卡一次；human 问题只呈现一次，action 展示操作预览、确认点和实际结果。

没有特殊需求时省略 `presentation`。轮询和状态刷新不重复展示；只有用户输入、资源、返工要求或节点内容发生变化时才更新。不要重复输出空的 instructions 占位。
- 任务执行节点的节点卡只展示一次；每个编码 task 使用自己的任务简报。轮询或状态刷新不重复展示；只有用户输入、资源、返工要求或节点内容发生变化时才更新展示。

节点卡不包含宿主隐藏的系统提示或 MCP 工具内部定义。

按 `interactions` 顺序询问本轮生效且尚未回答的问题，不猜测用户选择。用 `lm-spec node input <node> --answers-json '<JSON>'` 提交，再查 `task next`。节点仍待答时重新运行 `node prompt`，按新的 `when` 结果补充信息。`human` 收齐回答后由 CLI 决定流转，不能再用 node complete。单项 confirmed 确认可用 task confirm 或 reject，验收决定必须用 node input。

若节点输入卡要求 `user-explicit` 完成，用户回答一个问题或补充信息本身不代表节点结束。把回答纳入当前节点并继续必要的澄清或工作；不要因为信息看起来已足够就自行运行 `node complete`、进入下一节点，也不要每轮都重复询问是否继续。只有用户明确表示完成当前节点或进入下一步后，才整理产物并结束节点。该约束由节点指令提供，CLI 不会独立判断自然语言是否构成用户授权。

`resources.mode` 为 choose 时先展示资源选择，使用 `{"resources":["skill:名称","mcp:名称"]}` 或单独的 all、none。all 模式按条件使用，none 模式禁用。只按输入卡生效的 `resources.items` 顺序读取技能和调用工具。必要资源不可用时暂停，提示补齐或改选可行方式。不可假定配置登记等于 MCP 已接通。

同一 `execution.group` 的节点声明 `execution.mode: subagent`、`execution.parallel: true`，并保持相同 `dependsOn`。分别生成并展示组内输入卡后再并行启动；若有资源选择，先收齐用户选择。传给子代理的 prompt 使用对应节点输入卡原文。

派发 `subagent` 任务时，CLI 按当前节点声明附加技能和 MCP 信息：DSH 原生子代理收到完整交接提示；Copilot 收到技能/资料附件和 MCP 说明文件；Codex 收到通过 stdin 传入的技能正文、资料与 MCP 声明。MCP 工具实际可用性仍由宿主配置决定；当前会话缺少必需工具时按 blocked 回报，不假装已调用。

0. **确认 CLI 并检查 npm 更新**：先运行 `npm ls --global lm-spec --depth=0`，确认 CLI 已安装并识别安装方式；再运行 `npm view lm-spec version --registry=https://registry.npmjs.org` 获取 npm 公共仓库的最新版本。若 `npm ls` 显示 `->` 和本地路径，表示 CLI 链接到源码：保留源码运行方式，不要建议切换或覆盖为 npm 包。若是 npm 全局安装，比较已安装版本与最新版本；发现更新时告知当前版本、最新版本和命令 `npm install --global lm-spec@latest --registry=https://registry.npmjs.org`，不要自行安装。用户选择更新时，等用户完成后再继续；用户选择暂不更新时，可继续并说明仍使用旧版本。若查询 npm 失败，说明无法确认最新版本，不猜版本、不阻塞流程。CLI 未安装时，提示安装（需 Node ≥ 24.9）：`npm install --global lm-spec`；安装后在项目根执行 `lm-spec setup`——按配置同步技能与 MCP、自动更新公共 `lm-spec` 技能，并重建缓存后继续下面的步骤。
1. 需要确认生效的流程、默认流程、文档目录或资源声明时，先读 `.spec/.cache/config.yaml` 与 `.spec/.cache/flow/<flow>.yaml`；缓存缺失时运行 `lm-spec setup` 重建，不要手工编辑 `.spec/.cache`。
2. 根据当前缓存的 `flows.enabled` 与 `flows.default` 选择流程；`full` 和 `lightweight` 是需求级别，不是流程名。用 `lm-spec task start <slug> --title "..."` 创建 design；指定流程时只选已启用的名称，有明确需要时用 `--level full|lightweight` 指定级别。已有 design 用 `lm-spec task status` 和 `lm-spec task next` 查看状态；有多个 design 时使用 `--design <标识>`。
3. 普通 agent 阶段按 `execution.mode` 内联执行或交给子代理；主 Agent 核实声明的文件产出后运行 `lm-spec node complete <node>`。`code-check` 只读审查，不要求文件产出：开始子代理检查前运行 `lm-spec node start <node>`。若返回原生子代理 `tool` 和 `arguments`，按当前宿主调用交接；通知或子代理结果回到主会话后核实发现，再运行 `lm-spec node complete <node> --run-id RUN_ID [--result-json <JSON>]`。没有通知 API 时，主 Agent 把 `childPrompt`、`nodeId` 和 `runId` 交给子代理；子代理运行 `lm-spec node report <node> --run-id RUN_ID --result-json <JSON>`，主 Agent 用 `lm-spec flow wait` 观察账本报告，核对后再 complete。`node report` 只写待核对结论，不执行 routing。返工结论包含受影响的已审查 task IDs 和原因，阻塞结论包含原因。CLI 根据模板路由回编码节点并保留原 task ID。任务登记、派发与节点流转以 `lifecycle.routing` 中的 action 为准；确认进入 waiting 后收集用户决定，轻量流程按模板合并确认。action 节点按注册操作推进。项目地图先 preview，确认后 apply，最后写 README。
   - 如果 code-check 子代理确认已停止且还没有报告，用 `lm-spec node abort <node> --run-id RUN_ID --reason "中断原因" --session-stopped` 将本次运行置为 blocked；不能确认停止时不 abort、不重派，先检查宿主会话并继续观察。已有报告时由主 Agent 核对并 complete。中断后要重试，先按账本 next action 运行 `lm-spec node input <node> --answers-json '{}'`，再 `lm-spec node start <node>` 生成新的 runId。`flow wait` 只读取账本，不通知或停止子代理。Human 节点被拒绝后流程终态为 `rejected`，不解锁下游；该状态不会替宿主停止已经运行的会话。
4. 在拆分方案经确认后，按带稳定 `id` 的 `task.register` route 登记实现任务；有 `input.targetNode` 时登记到指定编码节点，省略时由本节点执行。每项任务记录目标、文件范围、验收和依赖。编码节点通过 `task.dispatch` route 声明默认执行方式和允许方式；先按 `lifecycle.start.interactions` 收集默认选择，未指定 `--mode` 的任务继承该方式，显式 `--mode` 才覆盖默认。CLI 校验后把生效方式写入 `tasks.json` 的 `execution.mode`。多窗口统一按 `subagent`。前置 task 须审查通过。并行任务须允许并行并通过 `--write-scope` 声明不重叠的项目内文件或目录；共享接口、数据库等非文件冲突另行判断。`writeScope` 是声明而非权限隔离，不能仅凭它认定真实运行安全。
5. 使用 `lm-spec task dispatch <taskId> --manual` 内联执行，或按当前宿主能力选择适配器派发子 Agent。保存本次派发输出的 `runId`；完成后写入非空结果及节点声明的产出，执行 `lm-spec task submit <taskId> --run-id RUN_ID --status succeeded --summary "实际结果"`。将 RUN_ID 替换为本次实际返回的值，不从账本最新记录推测代替；blocked 或 failed 需提供 `--reason`。多个 design 时加 `--design <标识>`。
   - 子 Agent 开始及每个重要阶段后，按任务简报执行 `lm-spec task progress <taskId> --design <标识> --run-id RUN_ID --message "当前进展"`；调用长时间工具前增加 `--tool "工具名称"`，工具返回后去掉 `--tool` 并回报结果。工具调用等待期间不因普通心跳间隔判未知。
   - 主 Agent 负责协调节点和审查；账本仍由 CLI 管理。任何相关 task 未到 `reviewed` 都不得结束主会话，包括 pending、running、completed、rework_requested、blocked 和 failed。Copilot 用户级 Stop hook 会检查所有需求账本并阻止提前结束；hook 阻止后按状态派发/续接、等待运行任务、审查已提交结果或处理阻塞，并重复检查直到相关任务均 reviewed。只有运行中且没有其他可执行工作时，使用 `lm-spec flow wait --design <标识> --interval-ms 1000 --timeout-ms 30000`；即使并行任务中的另一个任务已 blocked，命令也会继续等仍运行任务的状态变化。超时返回最新快照后再次调用，不要空转；进度文字或心跳不会单独唤醒等待。任务提交后检查结果文件并执行主 Agent review，不能把宿主会话不可查询误判为任务完成，也不得因此重派任务。
   - DSH 子代理由主 Agent 调用宿主 `subagent` 工具；Copilot 通过 `code chat --mode agent --new-window` 新开 VS Code 窗口启动独立 Agent 会话。需要使用本机指定模型时，在 `.spec/user.yaml` 设置 `agents.copilot.profile`。DSH 会话标识来自宿主工具结果；Copilot CLI 不返回稳定会话 ID，账本记录 `copilot-chat` 与工作区。启动命令送达不代表任务完成。子代理完成后，主 Agent检查任务账本和结果，任务需 `task submit` 再由主 Agent `review`；普通 agent 节点检查声明的 `outputs` 后运行 `lm-spec node complete <nodeId>`；`code-check` 由主 Agent核对只读审查结论后用本次 runId `node complete`。
   - DSH 子代理收到返工时，主 Agent调用宿主 `send_message` 要求其在安全检查点暂停；Copilot 没有由 lm-spec 调用的会话定向消息 API，统一通过账本检查点交接。Copilot 子窗口在开始修改前及安全检查点执行 `task checkpoint ... --wait-for-rework`：无返工时立即返回 `continue`；发现返工时把旧 runtime 标为 `paused_for_rework`，并保持命令等待主 Agent登记新 runtime。主 Agent用 `flow wait` 观察账本中的 `runtimeStatus`，确认旧 runtime 暂停后执行 `task rework <taskId>`；新 runId 写入账本后，checkpoint 核对 Agent 类型与工作区，标记新 runtime 为 running，并把新 runId 和返工简报交回同一子窗口。`task request apply <requestId>` 自动启用这条 Copilot 检查点路径，不需要 `--polling`。此等待没有默认超时，可显式传 `--timeout-ms`。会话已停止时，检查点进程也会停止；主 Agent只有核实旧会话已停止后，才用 `task rework --session-stopped` 新开 VS Code 窗口。状态不明时不能重派。`flow wait` 只观察账本，不会中断子代理或向其发送消息；长工具调用期间，子代理要等工具返回后才能到达下一个检查点。`task progress --source host --host-status ...` 只更新 Agent 状态观察，不代替子代理提交 task。
6. 主 Agent 检查结果后用 `lm-spec task review <taskId> --pass --note "..."` 审查通过；只有 reviewed 才可解锁依赖。若审查不通过，`lm-spec task review <taskId> --rework --note "..."` 将返工要求追加到原任务文档并保留原 taskId；再用 `lm-spec task rework <taskId>` 交接。任务文档是返工要求的唯一正文来源，账本只记录返工 ID、状态和 runtime 关联。
   - Copilot 子代理在开始修改前及安全检查点执行 `lm-spec task checkpoint <taskId> --run-id <当前runId> --wait-for-rework`。若返回 `resume_rework`，读取返回的返工正文并使用返回的新 runId；不要继续使用旧 runId。DSH 按 host 通知流程暂停后，用新 runId 续接。`flow wait` 观察 task 状态、runtime 状态和 runId；它不判断宿主会话已退出。
   - 只有主 Agent 已核实旧会话确实停止，才能运行 `lm-spec task rework <taskId> --session-stopped`，为原 task 创建新 runtime 和新会话；该选项不能用于会话状态未知或仍运行的任务。没有可核验的会话状态时暂停，不能启动可能与旧会话冲突的执行者。
   - **按当前节点声明处理执行中的任务请求**：收到编码期间的变更后，先读取该节点的 `lifecycle.userIntents` 与同一节点的 `lifecycle.routing`。只有请求符合文字 `trigger` 才进入该分支；不要在节点开始时主动询问任务变更。按 `interactions` 收集未明确的答案：适配器能表达时用原生选择/输入 API，不能表达时把当前需要的问题合并成一条语言提示。若声明了必需的 select，原生 UI 和语言回退都必须展示模板中的相同选项，不得改成开放式问题或自行代选。用户已明确某字段时不重复询问；条件问题只在对应 `when` 成立时展示。一个请求同时包含返工和独立新增工作时，按两项独立变更分别处理，必要时分别触发同一 user-intent 交互；不能用一次分类把两项合并。
   - 每条事件 route 的 `on` 都必须有来源 `id`。`task-ready` 的 `on.id` 必须引用对应 `task.register` route 的 `id`；`user-intent` 的 `on.id` 必须引用同节点 `lifecycle.userIntents[].id`。ID 缺失、对不上或目标节点不一致时，先修正流程声明，不能猜测或继续派发。CLI 将登记来源保存为任务的 `sourceRouteId`，并在 `task add`、`task list`、`task show` 和派发结果中显示。
   - `lifecycle.routing` 中的 `on: { event: task-ready, id: ... }` 按 CLI 报告的可执行 task 调度；`on: { event: user-intent, id: ... }` 再结合 `when` 选择固定动作。`task.rework` 表示更新并续接选中的原 task；`task.create` 表示登记新的平铺 task；不要自行创造 action 名称。节点结果流转使用 `node.complete`、`node.retry`、`node.rework`、`node.pause`，不能把事件 route 当成节点完成结果。
   - **已有 task 返工**：若主会话提出，用 `lm-spec task request add --kind user-rework --target-task <taskId> --node <nodeId> --content "<用户原始要求>" --design <designId>` 暂存；若请求来自子代理，再附 `--source-task <taskId> --run-id <本次runId>`。主 Agent 用 `task request list` 检查并执行 `task request apply <requestId>`；返工正文追加到原任务文档，保持原 taskId。不能手工改账本。子代理只暂存请求并回报 requestId，不改共享文件。
   - **新增功能或任务**：主 Agent 先把已确认的新范围补进需求入口 `index.md`，再暂存请求并运行 `lm-spec task add <执行节点> --request <requestId> --title "..."` 创建新的平铺 task。按交互选择的执行方式传 `--mode inline|subagent`；未覆盖时沿用节点默认值。若选择 subagent，为新 task 新开会话，不复用提交请求的旧会话。
   - **运行中子代理的返工安全**：不要与仍运行的旧会话并发修改相同任务。先暂存请求，再由主 Agent检查并应用。Copilot 自动通过 `task checkpoint` 读账本，不传 `--polling`；DSH 通过宿主消息要求暂停。随后运行 `flow wait`，直到该 task 的 `runtimeStatus` 为 `paused_for_rework`，再执行 `task rework <taskId>`。旧 Copilot 子窗口的 checkpoint 等到账本出现新 runId 后会返回最新简报并继续；如果检查点命令已退出，子窗口仍可重新运行它接手。会话已结束则确认停止后使用 `--session-stopped` 新开窗口；状态不明时暂停，不能并发重派。
   - P5 验收确认明确选择 `rework` 时，这是对已审查 task 的正式验收返工分支，不再进行“新任务或返工”分类。按节点交互提交返工要求和目标 task；CLI 将返工追加到原任务文档、保留原 taskId 并回退到编码节点，不创建新 task。只有返工改变了已确认的需求或方案时才更新 `index.md`。独立新增功能才走 `user-addition` / `scope-change` 请求路径：先更新 `index.md`，再登记平铺新 task。`supplement` 只重跑验证，不创建编码 task。
7. **账本只能经 CLI 改**：`tasks.json` 的状态、结论、审查记录一律由 submit/review/confirm/node complete 等命令写入，任何情况下不得手工编辑——submit 因环境受限（如沙箱禁止 shell）跑不了时，把情况写进结果文件并在会话里报告 blocked，交主 Agent 处理；自己改账本伪造 completed/reviewed 属违规。reviewed 只能由主 Agent 审查后给出。只有用户明确要求初始化任务状态时才可运行 `lm-spec task reset <taskId[,taskId...]> --design <标识> --note "原因"`；它只改指定 task 的账本状态，保留运行记录，且不会停止宿主中的 Agent，重置可能仍运行的任务前须得到用户明确授权。
8. 最终文档同步节点按实际变更更新项目地图：在 `output.guide.capability` 指定的路径维护受影响能力说明；跨多个能力的流程按需维护 `output.guide.scenario`；共享术语写入 `output.guide.glossary`。README 只保留能力摘要、代码入口和链接，最后更新 `output.guide.readme` 指向的入口文件。按业务需要在能力或场景文档中补充业务流程图、状态机图和时序图；不创建或维护 `pages.yaml` 页面注册表。

## 文件检查范围

先审查代码，再选择验收方式。审查或验证完成后提交 `lm-spec node complete <node> --result-json '{"status":"passed"}'`。人工或混合验证须等到真实用户反馈。验证仅部分覆盖时提交 partial 和 reason，进入人工确认。验收决定 accept 表示接受，supplement 需补充 reason 后重新验证；P5 选择 rework 时，按交互选择已审查 task 并说明修订要求，CLI 将返工追加到原任务文档并回退到编码节点。代码审查发现缺陷可直接提交 failed、tasks、reason，仍走原 task 审查返工；环境阻塞提交 blocked 与 reason。恢复时按 CLI 提示重新输入，不能把命令返回成功当作验收通过。

补充验证和返工后，重新检查账本、读取当前返工记录、更新本轮证据。按 `task rework` 返回的 runId 和原任务范围执行；只有已核实旧会话停止后才可用 `--session-stopped` 建新会话，否则暂停。

返工复查和最终验收时，先对照任务结果和版本差异，确认本次需求实际改动的文件。Lint、格式和类型检查仅限其中仍存在的文件，不扩大到未改动的调用方或其他工作区改动。按文件类型向工具传入明确路径，清单为空时跳过。工具无法限定范围时记录未验证及原因，不自动运行全仓脚本或构建。功能验收仍按已确认的验收标准逐项核对。

## 文档怎么写（单一事实源）

编写流程产物时遵守以下规范：

- 优先使用有序列表、无序列表和表格组织结构化内容，禁止长篇大论。
- 保证内容完整闭环、前后术语一致；需求、方案、关键流程、输出和验收之间要能对应，同一概念始终使用同一名称。
- 尽量不要重复说明。同一事实只在一个文件里完整记录，其他文件用简短结论和相对路径引用，不复制段落、表格或数据。

各类事实的唯一记录位置如下：

- 需求背景、范围、验收标准与总体方案 → 当前流程声明的需求入口；默认入口为 `index.md`，不重复记录事实。
- 任务拆分和执行要求 → 按合并配置 `output.design.tasksDir` 和账本的 `task` 路径读取任务说明，默认是需求目录的 `tasks/`；返工要求读取原 task 文件中与 `currentRework` 对应的追加记录。
- 原始证据 → 按生效配置和流程节点声明的路径保存；任务结论写入账本指定的 `resultFile`，避免复制证据正文。
- guide 文档用 `lm-spec guide preview --target <相对 guide 目录路径> --content "..."` 预览，收到用户明确确认后先完成对应的 human 地图确认节点，再运行 `lm-spec guide apply --design <需求标识>`；正式产物只写入 `.spec/.cache/config.yaml` 的 `output.guide` 所指目录。内容过长必须走 `--file` 时，用完即删。先更新能力、术语或场景文档，最后更新 README；只有应用流程 guide.sync 节点声明的 README 输出才会推进该节点。

## 边界

- 不改 `.spec` 配置和流程 YAML，除非需求明确要求；`setup` 不写团队文件。团队变更应直接更新 `.spec/config.yaml` 或 `.spec/flows/` 并提交；`user.yaml` 和缓存属于本机状态。
- 需要用户确认的节点先确认再继续。
- 无法确认的事实标注为未验证，不替换为猜测。
