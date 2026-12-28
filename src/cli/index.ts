import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentRun, taskAttempt, taskReworkCount, taskSession } from '../tasks/state.js';
import { readLedger } from '../storage/ledger/index.js';
import type { FlowNode, Ledger, Verdict } from '../storage/ledger/types.js';
import { createAdapter, detectHost } from '../adapters/index.js';
import { applyNodeResources, loadFlow, projectPath, readLayered, readYaml, validName, type PlainObject } from '../project/config/index.js';
import { hasFlag, flagValue, parseArgs, requireValue, workspaceRoot, type ParsedArgs } from './args.js';
import { deriveFlowView, mergePlan } from '../controller/flow-state.js';
import { runOperation } from '../runtime/client.js';
import { runtimeEndpoint } from '../runtime/index.js';
import { classifyChange, createDesignContext, evidencePath, ledgerPath, loadProjectContext, nodeVariables, openDesign, expandPlaceholders, taskResultPath, today, type DesignContext } from '../documents/design/context.js';
import { nodeOutputPaths, nodeOutputSpecs } from '../nodes/shared/outputs.js';
import { previewInit, applyInit, renderLmSpecSkillContent, type InitApplyResult, type InitPreview } from '../project/init/index.js';
import { listSharedSkills, projectSkillsRoot, sharedSkillsRoot } from '../resources/skills/index.js';
import { probeResources } from '../resources/probe.js';
import { type ResourceProbe } from '../resources/types.js';
import { previewSkillInstall, applySkillInstall, type SkillInstallApplyResult, type SkillInstallPreview, type SkillInstallTarget } from '../resources/skills/install.js';
import { loadCatalog } from '../resources/catalog/index.js';
import { loadAgents, type AgentDefinition } from '../resources/agents/index.js';
import { previewMcpConfig, expandMcpConfigTargets, applyMcpConfig, type McpAgent, type McpConfigPreview, type McpConfigApplyResult, type McpScope } from '../mcp/config/index.js';
import { previewResourceConfig, applyResourceConfig, previewUserResources, applyUserResources, type ResourceConfigPreview } from '../project/config/user-resources.js';
import { refreshCache, CONFIG_CACHE_PATH, FLOW_CACHE_DIR } from '../project/config/cache.js';
import { afterGitNexusInit, parseGitNexusChoice } from './wizard/gitnexus.js';
import { initWizard } from './wizard/init.js';
import { WizardCancel, runSteps, type WizardIO, type WizardStep } from './wizard/engine.js';
import { createTextIO } from './wizard/text.js';
import { createTuiIO } from './wizard/tui.js';
import { applyClean, previewClean, type CleanPreview } from '../project/clean/index.js';
import { registerProject } from '../project/workbench/registry.js';

import { output, readJsonFile, syncNodeStatuses, resolveDesign, requirePosition, nextTaskId, currentLedger, taskBrief } from './shared.js';
import { commandInit, commandSkillInstall, commandSkillList, commandCatalog, commandMcpConfig, commandMcpServe, commandCredentials, promptSecret, commandSetup, commandAgents, mcpDeclarations, commandConfig, requireVersionedUserLayer, commandDoctor, createAdapterSafe } from './commands/project.js';
import { commandStart, padDisplay, renderStatus, commandNext, commandApproval, commandTaskAdd, commandTaskList, commandTaskShow, commandTaskProgress, commandTaskCheckpoint, commandTaskReset, commandTaskConfigure, commandBugAdd, adapterOptions, commandDispatch, commandSubmit, commandReview, commandRework, commandResume, commandGuide, commandCheck, describeCleanPreview, commandClean, commandArchive, commandTemplate } from './commands/task.js';
import { commandTaskRequest } from './commands/task-requests.js';
import { commandNodeAbort, commandNodeComplete, commandNodeInput, commandNodePrompt, commandNodeReport, commandNodeStart } from './commands/node.js';
import { commandUpgrade } from './commands/user.js';
import { commandFlowActiveTasks, commandFlowWait } from './commands/flow.js';
import { commandChangeGlobal, commandChangeUser } from './commands/change.js';
import { syncCopilotStopHook } from '../adapters/copilot/hooks/stop.js';
const COMMANDS: Record<string, (root: string, parsed: ParsedArgs) => Promise<void>> = {
  change: async (root, parsed) => {
    const scope = parsed.positional.shift();
    if (scope === 'user') return commandChangeUser(root, parsed);
    if (scope === 'global') return commandChangeGlobal(root, parsed);
    throw new Error('change 需要 user|global');
  },
  upgrade: commandUpgrade,
  init: commandInit,
  config: async (root, parsed) => {
    if (parsed.positional.length) throw new Error('config 仅用于查看生效配置；本机初始化请运行 lm-spec setup');
    return commandConfig(root, parsed);
  },
  view: async (root, parsed) => {
    const sub = parsed.positional.shift();
    if (sub === 'config') return commandConfig(root, parsed, true);
    if (sub === 'catalog') return commandCatalog(root, parsed);
    if (sub === 'agents') return commandAgents(root, parsed);
    if (sub === 'credentials') return commandCredentials(root, { ...parsed, positional: ['list'] });
    throw new Error('view 需要 config|catalog|agents|credentials');
  },
  serve: async (root, parsed) => {
    if (parsed.positional.shift() !== 'mcp') throw new Error('serve 需要 mcp');
    return commandMcpServe(root, parsed);
  },
  login: (root, parsed) => commandCredentials(root, { ...parsed, positional: ['login', ...parsed.positional] }),
  doctor: (root, parsed) => commandDoctor(root, parsed),
  catalog: commandCatalog,
  agents: commandAgents,
  mcp: async (root: string, parsed: ParsedArgs) => {
    const sub = parsed.positional.shift();
    if (sub === 'config') { await commandMcpConfig(root, parsed); return; }
    if (sub === 'serve') { await commandMcpServe(root, parsed); return; }
    throw new Error('mcp 需要 config|serve');
  },
  clean: commandClean,
  setup: commandSetup,
  credentials: commandCredentials,
  guide: commandGuide,
  template: commandTemplate,
};

const COMMAND_USAGE: Record<string, string[]> = {
  change: [
    'lm-spec change user [--flows a,b] [--default-flow a] [--agents copilot,dsh] [--preview]',
    'lm-spec change global [--flows a,b] [--default-flow a] [--agent <id>] [--preview]',
    '',
    'user 修改本机 user.yaml 的流程和 Agent，并按本机状态重建资源与缓存。',
    'global 修改项目共享 config.yaml 的团队流程与推荐 Agent；实际 Agent 选择仍由每台机器的 user.yaml 覆盖。',
  ],
  upgrade: ['lm-spec upgrade [--preview]', '更新团队启用流程对应的内置流程与文档模板、补齐配置默认项；迁移旧本机 Agent/MCP 设置到 user.yaml，并重建 .spec/.cache。'],
  view: ['lm-spec view config|catalog|agents|credentials', '查看配置、资源来源或 Agent 配置位置。'],
  serve: ['lm-spec serve mcp [--servers a,b]'],
  login: ['lm-spec login <服务名>'],
  init: [
    'lm-spec init              交互终端中启动初始化向导；非交互默认直接初始化',
    'lm-spec init --flows a,b --default-flow a --docs-root docs',
    '             [--skills x,y] [--mcps a,b]',
    '             [--skill-install project|shared|skip]',
    '             [--agents-md inject|skip] [--templates copy|skip] [--preview]',
    '             [--gitnexus-index yes|no] [--gitnexus-download yes|no] [--gitnexus-storage <项目内相对路径>] [--interactive]',
    '',
    '默认直接写入；加 --preview 只展示拟写入内容而不落盘。config.yaml 保存团队流程与资源要求；project.yaml 保存项目输出路径和公共变量；user.yaml 保存本机 Agent、资源状态和个人流程选择。已存在的项目流程与模板不覆盖。',
    'AGENTS.md 默认注入 lm-spec 管理段：已有文件注入指引，不存在时创建；已有的管理段保持幂等。--agents-md skip 可完全不改 AGENTS.md。',
    'Copilot 用户级 MCP 配置同步到本机所有 VS Code profiles；DSH 等需要 profile 的宿主仍按宿主配置选择。',
    '技能与 MCP 逐项探测本机可用性：resources 是查过的位置，actions 是缺失资源的补齐提示。缺失项保留在团队配置和流程模板中，不写入 user.yaml 可用清单；执行缓存按 user.yaml 过滤。',
    'lm-spec setup 以 config.yaml 和当前启用流程的节点资源为需求来源，按已选 Agent 补齐本机技能与 MCP，再把本机实际可用项同步到 user.yaml。MCP 按 Agent 配置中的服务名检查，不连接服务验证工具。',
    '--skill-install 指定缺失技能补装到哪里：project 装到项目 .agents/skills（默认），shared 装到公共 ~/.agents/skills，skip 不补装。',
    '选择 GitNexus 后，初始化完成时单独询问是否解析；非交互使用 --gitnexus-index yes|no，默认不解析。',
    '默认只用本地已有版本；允许 npm 下载需另选 --gitnexus-download yes。解析使用 gitnexus@1.6.12 analyze --index-only。',
    '索引目录默认沿用 GitNexus 原生位置 <项目根>/.gitnexus，不额外注入变量；这样 clone 后无论跑 init 还是直接 gitnexus analyze 都落在同一目录，多人协作无需约定。',
    '--gitnexus-storage <项目内相对路径> 可自定义索引位置；不要放在 .spec 下，因为 lm-spec clean 会删除整个 .spec。默认使用项目根目录 .gitnexus；自定义位置通过 GITNEXUS_STORAGE_PATH 写入 GitNexus 全局注册表，之后 CLI 与 MCP 无需再设变量即可定位。',
    '改过位置后项目根若残留旧 .gitnexus，init 只提示手动删除，不自动迁移；注册表在用户主目录，换机器需重新 init。',
    'GitNexus 项目解析期间可能自行联网获取数据库扩展，与 npm 下载选项分开。',
  ],
  config: ['lm-spec config [--json]', '', '输出 .spec/config.yaml、.spec/project.yaml 与 .spec/user.yaml 合并后的生效配置（团队流程要求、项目输出变量、本机 Agent 与资源状态）。', '只解析配置，不探测技能、MCP 与适配器；需要这些用 doctor。默认输出可读文本，--json 输出结构化结果。'],
  setup: [
    'lm-spec setup [--agents copilot,dsh] [--preview]',
    '',
    '首次在本机运行或切换 Agent。交互选择一个或多个 Agent、技能安装位置、MCP 接入方式和配置位置；--agents 用于非交互指定。',
    '按 config.yaml 和当前启用流程的节点资源要求补齐本机资源；已有 MCP 可迁移到选中的 Agent 配置，目标同名服务保留不覆盖。',
    '自动安装公共 lm-spec 技能、同步 Copilot agentStop hook、记录 user.yaml 的本机可用资源并重建 .spec/.cache。--preview 仅展示计划。',
  ],
  credentials: [
    'lm-spec login <服务名>',
    'lm-spec credentials list',
    '',
    '用户级凭据管理，全局命令，不依赖项目初始化，任意目录可执行。',
    'login 展示获取步骤 → 粘贴令牌（不回显）→ 真实校验（figma /v1/me、云效 MCP initialize）→ 通过后写入 ~/.lm-spec/credentials.yaml。',
    'list 只列每个服务的键名与来源（file/env/missing），绝不回显值。',
    '凭据全项目共用，不进 Git；网关读取顺序为凭据文件 → 进程环境变量兜底。LM_SPEC_HOME 可重定向目录（测试用）。',
  ],
  doctor: ['lm-spec doctor [--web | --json]', '', '检查配置、默认 lm-spec 技能、生效配置 resources.skills/mcps 与流程节点声明的资源是否真实存在（L06 error）、flowResources 是否漏登记（L06 warn）、旧单层格式是否需迁移，与两个适配器的能力声明；resources 列出技能、MCP 状态及实际查过的位置。TTY 下可选择打开本机 Design/节点/Task 工作台；--web 直接启动，--json 输出诊断 JSON。'],
  clean: [
    'lm-spec clean [--preview] [--keep-shared]',
    '',
    '清除 lm-spec init 生成的文件和内容：项目 .spec 目录、AGENTS.md 的 lm-spec 标记段、项目外公共技能 ~/.agents/skills/lm-spec。',
    '默认直接删除，加 --preview 只预览拟删除与拟修改项；已不存在的内容自动跳过（幂等）。',
    '删 .spec 时若其中含 .gitnexus 索引，一并从 GitNexus 全局注册表 ~/.gitnexus/registry.json 注销本仓库，避免悬空条目。',
    'AGENTS.md 只移除 lm-spec 标记段并保留用户内容；仅当整文件等于 init 模板时才删除文件；标记不完整时拒绝并提示手工修复。',
    '--keep-shared 保留项目外公共技能（位于用户目录，删除会影响本机所有 lm-spec 项目）。',
    '不处理 docs/、.git/info/exclude 与项目根 .gitnexus；如需清理 GitNexus 索引本体请用 gitnexus clean。',
  ],
  skill: [
    'lm-spec skill install <name> [--to project|shared] [--from <本地技能目录>] [--preview]',
    'lm-spec skill list',
    '',
    '从本地技能库或来源仓库获取技能并安装到项目或公共目录；已存在的同名文件不覆盖。',
    '默认直接写入，--preview 只展示预览与 targetDir。--to 默认 project，shared 写入工作区之外的用户级公共目录。',
    '来源按资源清单确定（见 lm-spec catalog），清单给出技能在来源中的精确路径，嵌套技能也能取到。',
    'skill list 列出项目与公共目录下含 SKILL.md 的技能。',
  ],
  catalog: [
    'lm-spec catalog            列出全部技能与 MCP 的来源映射',
    'lm-spec catalog <name>     查看单个资源的来源与路径',
    '',
    '清单记录名字 → 来源 → 路径，skill install 按它决定去哪获取。',
    '默认读包内 assets/catalog.yaml，项目 .spec/catalog.yaml 覆盖，LM_SPEC_CATALOG 可指定其他文件。',
    'MCP 记录来源性质与配置写法；lm-spec setup 会依据清单补齐本机 Agent 配置，不保存凭据。',
  ],
  mcp: [
    'lm-spec mcp config <name> --agent <id> [--scope project|shared] [--profile <name>] [--preview]',
    'lm-spec mcp serve [--servers a,b]',
    'lm-spec mcp serve swagger          （兼容旧入口：单独启动内置 Swagger 服务）',
    '',
    '手动把单个 MCP 写入指定宿主配置。--agent 决定写哪个客户端，--scope 决定项目级还是用户级。',
    '默认 --agent copilot --scope project。可用 --agent 与各宿主配置位置由宿主清单决定，见 lm-spec agents。',
    '清单里没有项目级位置的宿主（如 codex、dsh）需改用 --scope shared；dsh 用 --profile 指定 profile。',
    'Copilot 用户级目标默认写入本机所有 VS Code profiles；手动传 --profile 时才只写指定的 profile。',
    '默认直接写入，--preview 只预览拟写入内容；已配置的服务不重复写入，原文件其余内容保留。',
    '推荐宿主只配一条 lm-spec 聚合网关（mcp config lm-spec 或 setup）；所有工具经网关取得，名为 服务名__工具名。',
    'serve 启动聚合网关：项目内按合并 config 的 resources.mcps，项目外按清单默认集合；--servers 显式指定。',
    'stdio 服务懒启动子进程转发，http 服务转发请求并注入鉴权头；凭据来自 credentials login。子进程随网关退出。',
    'magpie、node_repl 等宿主自管服务不经网关代理。',
  ],
  agents: [
    'lm-spec agents            列出全部执行宿主及其 MCP 配置位置',
    'lm-spec agents <id>       查看单个宿主的格式与路径模板',
    '',
    '宿主清单记录每个 agent 把 MCP 配在哪、用什么格式；mcp config 与存在性探测共用这份事实。',
    '默认读包内 assets/agents.yaml，项目 .spec/agents.yaml 覆盖，LM_SPEC_AGENTS 可指定其他文件。',
    '路径用 {home}、{appData}、{root}、{profile} 锚点表示，不写死本机绝对路径。',
  ],
  task: [
    'lm-spec task start|status [--full]|next|confirm|reject|check|archive',
    'lm-spec task dispatch|submit|review|resume <taskId>',
    'lm-spec task rework <taskId> [--session-stopped] 交接返工；Copilot 自动使用账本检查点',
    'lm-spec task reset <taskId[,taskId...]> --note "原因" [--design <slug>]',
    'lm-spec task configure --task-scopes "taskId=绝对路径;taskId=绝对路径" --mode subagent --parallel --note "原因" [--design <slug>]',
    'lm-spec task progress <taskId> --message "..." [--source agent|host] [--host-status running|completed|failed|unknown] [--tool "..."] [--run-id <id>] [--session-id <id>] [--design <slug>]',
    'lm-spec task checkpoint <taskId> --run-id <id> [--wait-for-rework] [--timeout-ms <ms>]  子代理检查返工；可暂停后等待新 runId',
    'lm-spec task request add --kind user-rework --target-task <id> (--content "..."|--file <path>) [--source-task <id> --run-id <id>] [--design <slug>]',
    'lm-spec task request add --kind user-addition|scope-change (--content "..."|--file <path>) [--node <taskExecution-node>] [--source-task <id> --run-id <id>] [--design <slug>]',
    'lm-spec task request apply <requestId>  将返工写入原任务；Copilot 自动使用账本检查点',
    'lm-spec task request list [--design <slug>]',
    'lm-spec task request reject <requestId> --reason "原因" [--design <slug>]',
    'lm-spec task add <node> --title "..." [--request <requestId>] [--id task-x] [--bugs BUG-001,BUG-002] [--depends-on a,b] [--resource f] [--agent copilot|dsh] [--mode inline|subagent] [--manual] [--parallel --write-scope path,...]',
    'lm-spec task list [--status <state>] [--full]',
    'lm-spec task show <taskId>',
    '',
    'tasks.mode=plan 按 target 登记到 execute 节点；agent 阶段用 node complete 登记 outputs；code-check 子代理必须先 node start，再由主会话核对并 complete；中断时 node abort 后可恢复重试。',
  ],
  bug: [
    'lm-spec bug add --source-id <云效工作项ID> --title "..." [--url <工作项地址>] [--design <slug>]',
    '',
    '仅用于 bugfix 流程；按 bugfix/bug-record 模板创建单 Bug 文档，并登记到需求 tasks.json 的 bugs 列表。',
  ],
  node: [
    'lm-spec node prompt <node> [--design <slug>]   输出指定节点执行卡',
    'lm-spec node prompt --next [--design <slug>]   唯一节点就绪时一步获取当前执行卡',
    'lm-spec node input <node> --answers-json <JSON> [--prompt] [--full] [--design <slug>]   保存当前轮答案；--prompt 附带更新后的节点卡',
    'lm-spec node start <code-check-node> [--design <slug>]   标记 code-check 运行；返回 runId 和可用的原生 handoff',
    'lm-spec node report <code-check-node> --run-id <id> --result-json <JSON> [--design <slug>]   写入待主会话核对的报告，不触发 routing',
    'lm-spec node abort <code-check-node> --run-id <id> --reason <text> --session-stopped [--design <slug>]   确认子代理会话停止后解除运行状态',
    'lm-spec node complete <node> [--run-id <id>] [--result-json <JSON>] [--design <slug>]   核验当前 code-check runId、输出并登记阶段结果',
  ],
  guide: [
    'lm-spec guide preview --target <相对 guide 目录路径> --content "..." | --file <f>',
    'lm-spec guide apply',
  ],
  template: [
    'lm-spec template                       列出模板及其来源',
    'lm-spec template <templateId> [--var k=v,..] [--json]',
    '',
    '默认输出 Markdown 骨架，元信息走 stderr；--json 输出结构化结果。',
    'template ID 可写为 flow/name；项目 templates.dir/<template ID>.md 优先于包内模板。',
  ],
  runtime: [
    'lm-spec runtime          前台常驻运行进程，Ctrl+C 退出',
    'lm-spec runtime stop     停止本工作区的运行进程',
    '',
    '一般由命令按需拉起，连续空闲后自退；移除工作区前建议先 stop。',
  ],
  hooks: [
    'lm-spec hooks install [--preview]',
    '',
    '安装用户级 Copilot agentStop hook；setup 也会自动同步。账本中仍有未审查或未解决的任务时，Copilot 会要求主 Agent 继续处理。',
  ],
  flow: [
    'lm-spec flow wait [--design <标识>] [--interval-ms 1000] [--timeout-ms <毫秒>] [--full]',
    'lm-spec flow active-tasks            列出所有需求账本中尚未 reviewed 的任务（JSON）',
    '',
    '默认仅返回变化的节点和任务；nextActions 仅在变化时返回，--full 返回完整快照。普通进度心跳不会重复唤醒。',
    '默认持续等待有效账本变化；可用 --timeout-ms 设置单次等待上限（0 表示立即返回），Ctrl+C 可中断。没有运行中任务时，存在可处理动作会立即返回；仍有并行任务运行时，即使流程整体 blocked 也继续等待状态变化。',
    'DSH 可由宿主插件在子代理结束时通知主会话；没有通知 API 的宿主使用此命令轮询。',
  ],
};

export async function main(argv: string[]): Promise<void> {
  const parsed = parseArgs(argv);
  const name = parsed.positional.shift()!;
  const root = workspaceRoot(parsed.flags);
  if (hasFlag(parsed.flags, 'help')) {
    const usage = COMMAND_USAGE[name];
    if (!usage) throw new Error(`未知命令：${name}`);
    output([`lm-spec ${name}`, '', ...usage].join('\n'));
    return;
  }
  const globalCommands = new Set(['login', 'credentials', 'catalog', 'agents', 'mcp', 'serve', 'runtime', 'skill', 'hooks']);
  const checkingActiveTasks = name === 'flow' && parsed.positional[0] === 'active-tasks';
  if (!globalCommands.has(name) && name !== 'init' && !checkingActiveTasks) await registerProject(root);
  if (name === 'init') {
    await commandInit(root, parsed);
    await registerProject(root);
    return;
  }
  if (name === 'skill') {
    const sub = parsed.positional.shift();
    const handler = sub === 'install' ? commandSkillInstall : sub === 'list' ? (root: string) => commandSkillList(root) : undefined;
    if (!handler) throw new Error('skill 需要 install|list');
    await handler(root, parsed);
    return;
  }
  if (name === 'task') {
    const sub = parsed.positional.shift();
    const handlers: Record<string, (root: string, parsed: ParsedArgs) => Promise<void>> = {
      add: commandTaskAdd, request: commandTaskRequest, configure: commandTaskConfigure, list: commandTaskList, show: commandTaskShow,
      reset: commandTaskReset,
      start: commandStart, status: async (r, p) => renderStatus(r, await resolveDesign(r, p, 'status'), hasFlag(p.flags, 'full')),
      progress: commandTaskProgress,
      checkpoint: commandTaskCheckpoint,
      next: commandNext, confirm: (r, p) => commandApproval(r, p, true), reject: (r, p) => commandApproval(r, p, false),
      check: commandCheck, archive: commandArchive, dispatch: commandDispatch, submit: commandSubmit,
      review: commandReview, rework: commandRework, resume: commandResume,
    };
    const handler = sub ? handlers[sub] : undefined;
    if (!handler) throw new Error('task 需要 start|status|next|confirm|reject|check|archive|add|request|list|show|dispatch|progress|checkpoint|reset|submit|review|rework|resume');
    await handler(root, parsed);
    return;
  }
  if (name === 'bug') {
    const sub = parsed.positional.shift();
    if (sub !== 'add') throw new Error('bug 需要 add');
    await commandBugAdd(root, parsed);
    return;
  }
  if (name === 'node') {
    const sub = parsed.positional.shift();
    if (sub === 'prompt') await commandNodePrompt(root, parsed);
    else if (sub === 'input') await commandNodeInput(root, parsed);
    else if (sub === 'start') await commandNodeStart(root, parsed);
    else if (sub === 'report') await commandNodeReport(root, parsed);
    else if (sub === 'abort') await commandNodeAbort(root, parsed);
    else if (sub === 'complete') await commandNodeComplete(root, parsed);
    else throw new Error('node 需要 prompt|input|start|report|abort|complete');
    return;
  }
  if (name === 'flow') {
    const sub = parsed.positional.shift();
    if (sub === 'wait') await commandFlowWait(root, parsed);
    else if (sub === 'active-tasks') await commandFlowActiveTasks(root);
    else throw new Error('flow 需要 switch|wait|active-tasks');
    return;
  }
  if (name === 'hooks') {
    const sub = parsed.positional.shift();
    if (sub !== 'install') throw new Error('hooks 需要 install');
    const result = await syncCopilotStopHook(hasFlag(parsed.flags, 'preview'));
    output({ ...result, message: result.warning ? 'Copilot Stop hook 未安装' : 'Copilot Stop hook 安装处理完成' });
    return;
  }
  if (name === 'runtime') {
    const { startRuntime, stopRuntime } = await import('../runtime/index.js');
    const endpoint = await runtimeEndpoint(root);
    if (parsed.positional[0] === 'stop') {
      const stopped = await stopRuntime(root);
      output(stopped
        ? { message: '运行进程已停止', endpoint }
        : { message: '该工作区没有运行中的进程', endpoint });
      return;
    }
    let runtime;
    try {
      runtime = await startRuntime(root, { idleTimeoutMs: 0 });
    } catch (error) {
      throw new Error(`${error instanceof Error ? error.message : String(error)}\n端点：${endpoint}`);
    }
    output({ message: '运行进程已启动，Ctrl+C 退出', endpoint });
    await new Promise<void>(resolve => {
      const stop = (): void => void runtime.close().then(resolve, () => resolve());
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    return;
  }
  const handler = COMMANDS[name];
  if (!handler) throw new Error(`未知命令：${name}`);
  await handler(root, parsed);
}


