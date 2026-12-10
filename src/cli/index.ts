import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentRun, readLedger, taskAttempt, taskReworkCount, taskSession, type FlowNode, type Ledger, type Verdict } from '../ledger/index.js';
import { createAdapter, detectHost } from '../adapters/index.js';
import { applyNodeResources, loadFlow, projectPath, readLayered, readYaml, validName, type PlainObject } from '../config/index.js';
import { hasFlag, flagValue, parseArgs, requireValue, workspaceRoot, type ParsedArgs } from './args.js';
import { deriveFlowView, mergePlan } from './flow-state.js';
import { runOperation } from './runtime.js';
import { runtimeEndpoint } from '../runtime/index.js';
import { classifyChange, createDesignContext, evidencePath, ledgerPath, loadProjectContext, nodeOutputPaths, nodeOutputSpecs, nodeVariables, openDesign, expandPlaceholders, reworkPath, taskResultPath, today, type DesignContext } from './context.js';
import { BUILTIN_TEMPLATE_NAMES, renderTemplate, resolveTemplate } from '../templates/index.js';
import { previewInit, applyInit, renderLmSpecSkillContent, type InitApplyResult, type InitPreview } from '../init/index.js';
import { syncBidirectional } from '../sync/bidirectional.js';
import { applyFeature, previewFeature, type FeaturePreview } from '../features/index.js';
import { listSharedSkills, probeResources, projectSkillsRoot, sharedSkillsRoot, type ResourceProbe } from '../resources/index.js';
import { previewSkillInstall, applySkillInstall, type SkillInstallApplyResult, type SkillInstallPreview, type SkillInstallTarget } from '../resources/install.js';
import { loadCatalog } from '../resources/catalog.js';
import { loadAgents, type AgentDefinition } from '../resources/agents.js';
import { previewMcpConfig, expandMcpConfigTargets, applyMcpConfig, type McpAgent, type McpConfigPreview, type McpConfigApplyResult, type McpScope } from '../resources/mcp-config.js';
import { previewResourceConfig, applyResourceConfig, previewUserResources, applyUserResources, type ResourceConfigPreview } from '../resources/user-resource-config.js';
import { refreshCache, CONFIG_CACHE_PATH, FLOW_CACHE_DIR } from '../config/cache.js';
import { afterGitNexusInit, parseGitNexusChoice } from './gitnexus-init.js';
import { initWizard } from './init-wizard.js';
import { WizardCancel, runSteps, type WizardIO, type WizardStep } from './wizard-engine.js';
import { createTextIO } from './wizard-text.js';
import { createTuiIO } from './wizard-tui.js';
import { applyClean, previewClean, type CleanPreview } from '../clean/index.js';

function output(value: unknown): void { console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2)); }

async function readJsonFile(root: string, relative: string, label: string): Promise<PlainObject> {
  const absolute = await projectPath(root, relative);
  let text: string;
  try { text = await readFile(absolute, 'utf8'); }
  catch { throw new Error(`${label} 读取失败: ${relative}`); }
  return JSON.parse(text) as PlainObject;
}

async function syncNodeStatuses(root: string, context: DesignContext, relativeLedger: string): Promise<Ledger> {
  const ledger = await runOperation(root, relativeLedger, { type: 'status' });
  const view = deriveFlowView(ledger, context.flow);
  const statuses = Object.fromEntries(view.nodes.map(node => [node.id, node.status]));
  if (view.nodes.some(node => node.status !== (ledger.nodes.find(item => item.id === node.id)?.status ?? 'pending'))) {
    return runOperation(root, relativeLedger, { type: 'syncNodes', statuses });
  }
  return ledger;
}

/** 优先读取 --design；--change 用于旧命令兼容。 */
async function resolveDesign(root: string, parsed: ParsedArgs, command: string, position = -1): Promise<DesignContext> {
  const flow = flagValue(parsed.flags, 'flow');
  const slug = flagValue(parsed.flags, 'design') ?? flagValue(parsed.flags, 'change') ?? parsed.positional[position];
  if (slug) return openDesign(root, slug, flow);
  const base = await loadProjectContext(root);
  const absolute = await projectPath(root, base.designsDir);
  const entries = await readdir(absolute, { withFileTypes: true }).catch(() => []);
  const changes: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try { await readFile(path.join(absolute, entry.name, base.config.output.design.ledger ?? 'tasks.json'), 'utf8'); changes.push(entry.name); } catch { /* 非需求目录 */ }
  }
  if (changes.length === 1) return openDesign(root, changes[0], flow);
  if (!changes.length) throw new Error(`${command} 找不到任何需求；先执行 lm-spec task start <slug> --title "..."`);
  throw new Error(`${command} 存在 ${changes.length} 个需求，请用 --design 指定其一：${changes.join('、')}`);
}

function requirePosition(parsed: ParsedArgs, index: number, command: string, hint: string): string {
  const value = parsed.positional[index];
  if (!value) throw new Error(`${command} 需要 ${hint}`);
  return value;
}

/** 任务 ID 在同一需求内递增，便于终端与文档引用。 */
function nextTaskId(ledger: Ledger): string {
  const used = new Set(ledger.tasks.map(task => task.id));
  for (let index = 1; index < 10000; index++) {
    const candidate = `task-${String(index).padStart(4, '0')}`;
    if (!used.has(candidate)) return candidate;
  }
  return `task-${randomUUID().slice(0, 8)}`;
}

async function currentLedger(root: string, context: DesignContext): Promise<{ ledger: Ledger; relative: string }> {
  const relative = await ledgerPath(context);
  return { ledger: await syncNodeStatuses(root, context, relative), relative };
}

async function taskBrief(context: DesignContext, node: PlainObject, task: PlainObject, designTitle?: string): Promise<string> {
  const variables = { nodeId: node.id, taskId: task.id, attempt: String(task.attempt ?? 1), nodeEvidence: evidencePath(context, node.id) };
  const specs = nodeOutputSpecs(context, node, variables);
  const prerequisites = node.prerequisites ?? {};
  const inputs = (node.inputs ?? []).map((input: PlainObject) => `${input.node}(${input.artifact ?? 'outputs'})`).join('、') || '无';
  // 套用模板的产出把骨架直接写进简报，子 Agent 无需再猜文档结构。
  const skeletons: string[] = [];
  for (const spec of specs) {
    if (!spec.template) continue;
    const resolved = await resolveTemplate(context.root, context.templatesDir, spec.template);
    if (!resolved) { skeletons.push(`- ${spec.file}\n  （模板 ${spec.template} 未找到，按节点说明自行组织）`); continue; }
    const rendered = renderTemplate(resolved.content, {
      ...nodeVariables(context, variables),
      taskId: task.id, taskTitle: String(task.title ?? ''), resultFile: String(task.resultFile ?? ''),
      nextResultFile: task.execution ? String(task.resultFile ?? '') : taskResultPath(context, task.id, (task.attempt ?? 1) + 1),
      designId: context.designId, flow: context.flowName, nodeName: String(node.name ?? node.id),
      title: designTitle ?? context.designId, date: context.designId.slice(0, 10),
    });
    skeletons.push(`- ${spec.file}（模板 ${resolved.source}${rendered.unresolved.length ? `；未替换占位符 ${rendered.unresolved.join('、')}` : ''}）\n\n\`\`\`markdown\n${rendered.text.trimEnd()}\n\`\`\``);
  }
  return [
    `# lm-spec 任务简报`,
    ``,
    `- 需求：${context.designId}  流程：${context.flowName}  节点：${node.name ?? node.id} (${node.id})`,
    `- 任务：${task.title} (${task.id})`,
    `- 工作区：${context.root}`,
    `- 需求目录：${context.designRef}`,
    ``,
    `## 目标与要求`,
    // instructions 里的裸占位符（如 {featuresDir}、{pageRegistry}）按合并配置与流程变量展开，
    // 子 Agent 拿到的是实际路径而不是待解析模板。
    (() => {
      const raw = String(node.instructions ?? '').trim();
      if (!raw) return '（节点未声明 instructions，按节点名称和上游产物执行）';
      const vars = nodeVariables(context, variables);
      // 裸占位符查节点变量；带点路径（如 {output.features.dir}）直接按合并配置树取值。
      return raw.replace(/\{([a-zA-Z_][\w]*(?:\.[a-zA-Z_][\w]*)*)\}/g, (match, name: string) => {
        if (typeof vars[name] === 'string') return vars[name];
        if (!name.includes('.')) return match;
        let cursor: any = context.config;
        for (const key of name.split('.')) {
          if (!cursor || typeof cursor !== 'object' || !(key in cursor)) return match;
          cursor = cursor[key];
        }
        return typeof cursor === 'string' || typeof cursor === 'number' ? String(cursor) : match;
      });
    })(),
    ``,
    `## 必须先读取`,
    `- 上游产物：${inputs}`,
    ...(Array.isArray(task.resources) && task.resources.length ? task.resources.map((item: string) => `- 附加资料：${item}`) : []),
    ``,
    `## 必须产出`,
    ...(specs.length ? specs.map(item => `- ${item.file}`) : ['- 结果文件（见下）']),
    `- 结果文件：${task.resultFile}`,
    ...(skeletons.length ? [``, `## 产出文档骨架`, ...skeletons] : []),
    ``,
    `## 前置能力`,
    `- 技能：${(prerequisites.skills ?? []).join('、') || '无'}`,
    `- MCP：${(prerequisites.mcp ?? []).map((item: string | PlainObject) => typeof item === 'string' ? `${item}(可选)` : `${item.server}${item.required ? '(必需)' : '(可选)'}`).join('、') || '无'}`,
    `- 工具：${(prerequisites.tools ?? []).join('、') || '无'}`,
    ...(Array.isArray(node.resourceInstructions) ? node.resourceInstructions.map((item: PlainObject) => `- ${item.resource}：${item.instructions}`) : []),
    `  CLI 不安装 MCP，也不修改宿主配置；缺失的必需能力要按 blocked 回传，不得编造资料。`,
    ``,
    `## 范围约束`,
    `- 只修改本任务允许的文件；需要扩大范围时先 blocked 并说明原因。`,
    `- 能从源码或既有文档确认的事实，不反问用户。`,
    ``,
    `## 完成后必须回写`,
    '```bash',
    `lm-spec task submit ${task.id} --design ${context.designId} --run-id RUN_ID --status succeeded --summary "实际产出与位置"`,
    `lm-spec task submit ${task.id} --design ${context.designId} --run-id RUN_ID --status blocked --reason "缺少什么、需要谁决定"`,
    '```',
    `RUN_ID 使用本次派发输出或派发消息中的运行 ID，不能从当前账本推测替换；结论字段 status ∈ succeeded|blocked|failed；succeeded 时 summary 非空且 reason 为空；结果文件必须存在且非空。`,
  ].join('\n');
}

async function commandInit(root: string, parsed: ParsedArgs): Promise<void> {
  if (hasFlag(parsed.flags, 'vscode-profile')) throw new Error('--vscode-profile 已不再用于 init；MCP 会自动检测所有 VS Code profiles，用户级写入也会覆盖全部 profiles');
  const onlyCwd = Object.keys(parsed.flags).every(name => name === 'cwd');
  const wizard = hasFlag(parsed.flags, 'interactive') || (onlyCwd && Boolean(process.stdin.isTTY && process.stdout.isTTY));
  if (wizard) {
    if (Object.keys(parsed.flags).some(name => name !== 'cwd' && name !== 'interactive')) {
      throw new Error('--interactive 不能与其他初始化选项同时使用；请在向导中选择');
    }
    const preview = await initWizard(root);
    if (!preview) return;
    const result = await applyInit(root, preview);
    const gitnexus = await afterGitNexusInit(root, preview, undefined, undefined);
    output({ message: '初始化完成', ...result, removed: preview.removed, actions: preview.actions, warnings: [...preview.warnings, ...(gitnexus?.warnings ?? [])], ...(gitnexus ? { gitnexus } : {}) });
    if (gitnexus?.status === 'failed') process.exitCode = 1;
    return;
  }
  const indexChoice = parseGitNexusChoice(parsed.flags['gitnexus-index'], 'gitnexus-index');
  const downloadChoice = parseGitNexusChoice(parsed.flags['gitnexus-download'], 'gitnexus-download');
  const selection = {
    flows: (flagValue(parsed.flags, 'flows') ?? flagValue(parsed.flags, 'flow') ?? 'standard').split(',').map(item => item.trim()).filter(Boolean),
    defaultFlow: flagValue(parsed.flags, 'default-flow') ?? flagValue(parsed.flags, 'flow') ?? 'standard',
    skills: (flagValue(parsed.flags, 'skills') ?? '').split(',').map(item => item.trim()).filter(Boolean),
    mcps: (flagValue(parsed.flags, 'mcps') ?? '').split(',').map(item => item.trim()).filter(Boolean),
    featuresMode: flagValue(parsed.flags, 'features-mode') ?? 'module',
    docsRoot: flagValue(parsed.flags, 'docs-root') ?? 'docs',
    pageSourceRoot: flagValue(parsed.flags, 'page-source-root'),
    agentsMd: flagValue(parsed.flags, 'agents-md') ?? 'inject',
    templates: flagValue(parsed.flags, 'templates') ?? 'copy',
    skillInstall: flagValue(parsed.flags, 'skill-install') ?? 'project',
    mcpMode: flagValue(parsed.flags, 'mcp-mode') ?? 'local',
  };
  const preview: InitPreview = await previewInit(root, selection);
  if (hasFlag(parsed.flags, 'preview')) {
    output({ message: `以下为拟写入内容：config.yaml 作为团队默认配置会被重写（含本次选择的推荐资源与 flowResources，保留 variables），user.yaml 保存本机已探测可用资源及个人覆盖，AGENTS.md ${selection.agentsMd === 'skip' ? '不注入' : '注入标记段'}，已存在的流程副本与模板不覆盖。resources 展示资源存在性探测，actions 展示缺失资源的补齐提示；流程 YAML 保留团队节点声明，缓存按 user.yaml 的本机可用清单过滤。去掉 --preview 即执行初始化；在交互终端运行 lm-spec init 可使用初始化向导。`, ...preview });
    return;
  }
  const result: InitApplyResult = await applyInit(root, preview);
  const gitnexus = await afterGitNexusInit(root, preview, indexChoice, downloadChoice, flagValue(parsed.flags, 'gitnexus-storage'));
  output({ message: '初始化完成', ...result, removed: preview.removed, actions: preview.actions, warnings: [...preview.warnings, ...(gitnexus?.warnings ?? [])], ...(gitnexus ? { gitnexus } : {}) });
  if (gitnexus?.status === 'failed') process.exitCode = 1;
}

async function commandSync(root: string, parsed: ParsedArgs): Promise<void> {
  const preview = hasFlag(parsed.flags, 'preview');
  const result = await syncBidirectional(root, 'template', { flow: flagValue(parsed.flags, 'flow'), preview });
  output({ message: preview ? '同步预览；建议使用 lm-spec update template' : '同步完成；建议使用 lm-spec update template', ...result });
}

async function commandSkillInstall(root: string, parsed: ParsedArgs): Promise<void> {
  const name = requirePosition(parsed, 0, 'skill install', '<技能名称>');
  // 位置优先级：显式 --to > 合并配置 resources.skillInstall（user.yaml 覆盖 config.yaml 团队默认）> project。
  // 团队默认随 config.yaml 进 Git，换机器 clone 后仍然生效。
  const savedSkillInstall = await readLayered(root)
    .then(result => (result.config.resources as PlainObject | undefined)?.skillInstall)
    .catch(() => undefined);
  const target = (flagValue(parsed.flags, 'to') ?? (savedSkillInstall === 'shared' || savedSkillInstall === 'project' ? savedSkillInstall : undefined) ?? 'project') as SkillInstallTarget;
  const preview: SkillInstallPreview = await previewSkillInstall(root, name, target, flagValue(parsed.flags, 'from'));
  if (hasFlag(parsed.flags, 'preview')) {
    // 预览只列路径与字节数；技能全文留在 preview 里供 apply 校验，不打印到终端。
    const { files, ...rest } = preview;
    output({
      message: `技能安装预览，目标目录 ${preview.targetDir}；已存在的同名文件不覆盖。去掉 --preview 即执行安装。`,
      ...rest,
      files: files.map(file => ({ path: file.path, bytes: Buffer.byteLength(file.content, 'utf8') })),
    });
    return;
  }
  const result: SkillInstallApplyResult = await applySkillInstall(root, preview);
  output({ message: '技能安装完成', ...result, warnings: preview.warnings });
}

async function commandSkillList(root: string): Promise<void> {
  const shared = await listSharedSkills();
  const projectDir = projectSkillsRoot(root);
  const entries = await readdir(projectDir, { withFileTypes: true }).catch(() => []);
  const project: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try { await readFile(path.join(projectDir, entry.name, 'SKILL.md'), 'utf8'); project.push(entry.name); } catch { /* 无 SKILL.md 不算可用技能 */ }
  }
  output({ projectDir, sharedDir: sharedSkillsRoot(), project: project.sort(), shared, message: '只列出含 SKILL.md 的目录；缺失技能用 lm-spec skill install <name> --to project|shared 补装。' });
}

/** 查看资源来源清单：名字 → 来源 → 路径，CLI 按这份映射决定去哪获取。 */
async function commandCatalog(root: string, parsed: ParsedArgs): Promise<void> {
  const catalog = await loadCatalog(root);
  const name = parsed.positional[0];
  if (name) {
    const skill = catalog.skills[name];
    const mcp = catalog.mcps[name];
    const bundled = catalog.bundledSkills[name];
    if (!skill && !mcp && !bundled) throw new Error(`资源清单 ${catalog.file} 中没有 ${name}；可补进清单后用 lm-spec skill install ${name} 获取`);
    output({
      file: catalog.file,
      name,
      ...(skill ? { kind: 'skill', source: catalog.sources[skill.source], path: skill.path } : {}),
      ...(bundled ? { kind: 'bundled-skill', ...bundled } : {}),
      ...(mcp ? { kind: 'mcp', mcp } : {}),
    });
    return;
  }
  output({
    file: catalog.file,
    sources: catalog.sources,
    skills: Object.values(catalog.skills).map(item => ({ name: item.name, source: item.source, path: item.path })),
    bundledSkills: Object.values(catalog.bundledSkills),
    mcps: Object.values(catalog.mcps),
    message: '技能按 name 查 source 与 path 后从远程获取；bundledSkills 随应用分发，无远程仓库；MCP 记录来源性质与配置指引，可用 lm-spec update user 按指引写入宿主配置，但不下载或启动服务本体。清单不含本机路径，本地副本用 LM_SPEC_SKILL_SOURCE_DIR 或 --from 指定。项目 .spec/catalog.yaml 可覆盖本清单。',
  });
}

/**
 * 把缺失的 MCP 写入指定宿主配置。agent 决定写哪个客户端、scope 决定项目级还是用户级。
 * 只写配置，不下载或启动服务本体；已配置的服务不重复写入。
 */
async function commandMcpConfig(root: string, parsed: ParsedArgs): Promise<void> {
  const name = requirePosition(parsed, 0, 'mcp config', '<MCP 名称>');
  const explicitAgent = hasFlag(parsed.flags, 'agent');
  const explicitScope = hasFlag(parsed.flags, 'scope');
  const explicitProfile = hasFlag(parsed.flags, 'profile');
  const previewOnly = hasFlag(parsed.flags, 'preview');
  // 目标优先级：显式 --agent/--scope > 合并配置 resources.mcpTargets（user.yaml 覆盖 config.yaml 团队默认）。
  // 团队默认随 config.yaml 进 Git，换机器 clone 后无需重新 user config。
  const savedTargets = await readLayered(root)
    .then(result => {
      const targets = (result.config.resources as PlainObject | undefined)?.mcpTargets;
      return Array.isArray(targets) ? targets as { agent: McpAgent; scope: McpScope; profile?: string }[] : [];
    })
    .catch(() => [] as { agent: McpAgent; scope: McpScope; profile?: string }[]);

  /** 逐个目标预览并写入；已配置的服务不重复写入。 */
  async function writeTargets(targets: { agent: McpAgent; scope: McpScope; profile?: string }[], useExplicitProfile = false): Promise<void> {
    if (!targets.length) throw new Error('没有可写入的 MCP 配置目标；请执行 lm-spec config user 保存目标，或指定 --agent');
    const results: unknown[] = [];
    for (const target of targets) {
      const expandedTargets = useExplicitProfile ? [target] : await expandMcpConfigTargets(root, target);
      for (const expandedTarget of expandedTargets) {
        const preview: McpConfigPreview = await previewMcpConfig(root, name, expandedTarget.agent, expandedTarget.scope, expandedTarget.profile);
        if (previewOnly) {
          output({
            message: preview.content === null
              ? `无法自动写入，请按 manual 说明处理。`
              : `拟写入 ${preview.target.display}（agent=${expandedTarget.agent}，scope=${expandedTarget.scope}）。去掉 --preview 即执行写入。`,
            ...preview,
          });
          continue;
        }
        if (preview.alreadyConfigured) {
          output({ message: `MCP ${name} 已在宿主配置中，未重复写入`, file: preview.target.file, warnings: preview.warnings });
          continue;
        }
        await applyMcpConfig(root, preview);
        results.push({ message: 'MCP 配置已写入', name: preview.name, file: preview.target.file, warnings: preview.warnings, next: '执行 lm-spec update user，将本机 MCP 可用清单同步到 user.yaml 并重建缓存' });
      }
    }
    if (!previewOnly) {
      if (!results.length) output({ message: '没有写入新的 MCP 配置；所有目标均已配置或无法自动写入。' });
      else for (const result of results) output(result);
    } else output({ message: 'MCP 配置预览结束；已列出的目标未写盘。' });
  }

  try {
    if (explicitAgent || explicitScope) {
      const agent = (flagValue(parsed.flags, 'agent') ?? 'copilot') as McpAgent;
      const scope = (flagValue(parsed.flags, 'scope') ?? 'project') as McpScope;
      const profile = flagValue(parsed.flags, 'profile');
      if (explicitProfile && !profile) throw new Error('--profile 需要非空名称');
      await writeTargets([{ agent, scope, ...(profile ? { profile } : {}) }], explicitProfile);
      return;
    }
    if (savedTargets.length) {
      await writeTargets(savedTargets);
      return;
    }
    throw new Error(`MCP ${name} 未指定写入目标；init 时选择 Agent 工具可保存团队默认，或执行 lm-spec config user 保存个人目标，或使用 --agent <id> [--scope project|shared] [--profile <name>]`);
  } finally {
  }
}

/**
 * 启动聚合 MCP 网关（stdio 对宿主）。
 * 兼容旧入口 `mcp serve swagger`：仍单独启动内置 Swagger 服务，名字不带前缀。
 * 不带参数或 --servers a,b 时启动网关：项目内按合并 config，项目外按清单默认集合。
 */
async function commandMcpServe(root: string, parsed: ParsedArgs): Promise<void> {
  const service = parsed.positional[0];
  if (service === 'swagger') {
    const { startSwaggerMcp } = await import('../mcp/lm-swagger/index.js');
    await startSwaggerMcp();
    return;
  }
  if (service) throw new Error(`mcp serve 不认识 ${service}；不带参数启动聚合网关，或 --servers a,b 指定服务`);
  const serversFlag = flagValue(parsed.flags, 'servers');
  const servers = serversFlag ? serversFlag.split(',').map(item => item.trim()).filter(Boolean) : undefined;
  const { startGateway } = await import('../gateway/index.js');
  await startGateway({ root, ...(servers ? { servers } : {}) });
}

/** 凭据管理：全局命令，不依赖项目初始化。login 引导获取 + 真实校验 + 保存；list 只列键名与来源。 */
async function commandCredentials(root: string, parsed: ParsedArgs): Promise<void> {
  const sub = parsed.positional.shift();
  const { credentialStatuses, verifyCredentials, writeServerCredentials, credentialsFile } = await import('../credentials/index.js');
  const catalog = await loadCatalog(root);
  if (sub === 'list') {
    const statuses = await credentialStatuses(catalog);
    output({ file: credentialsFile(), services: statuses, message: '只显示键名与来源（file/env/missing），不回显值。缺失时执行 lm-spec login <服务>' });
    return;
  }
  if (sub !== 'login') throw new Error('credentials 需要 login|list');
  const name = requirePosition(parsed, 0, 'credentials login', '<服务名>');
  const entry = catalog.mcps[name];
  if (!entry) throw new Error(`服务 ${name} 未收录在资源清单 ${catalog.file}`);
  const required = entry.credentials?.keys ?? [];
  if (!required.length) throw new Error(`服务 ${name} 不需要凭据，无需 login`);
  output(`获取 ${name} 凭据的步骤：`);
  for (const step of entry.credentials?.obtainSteps ?? []) output(`  - ${step}`);
  if (entry.credentials?.obtainUrl) output(`入口：${entry.credentials.obtainUrl}`);
  const key = required[0];
  const token = await promptSecret(`请粘贴 ${name} 的 ${key}（输入不回显）：`);
  if (!token) throw new Error('未输入凭据，已取消');
  const verification = await verifyCredentials(entry, { [key]: token });
  if (!verification.ok) throw new Error(`凭据校验未通过，未保存：${verification.message}`);
  const file = await writeServerCredentials(name, { [key]: token });
  output({ message: `${verification.message}；已保存`, file, next: '网关下次调用该服务时自动使用新凭据；已在运行的网关重启后生效' });
}

/** 隐藏输入一行：TTY 下不回显；管道输入按行读取（测试用）。 */
async function promptSecret(prompt: string): Promise<string> {
  process.stdout.write(prompt);
  if (!process.stdin.isTTY) {
    const { createInterface } = await import('node:readline');
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
    for await (const line of lines) { lines.close(); return line.trim(); }
    return '';
  }
  return new Promise(resolve => {
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    let value = '';
    const onData = (chunk: Buffer): void => {
      for (const byte of chunk) {
        if (byte === 13 || byte === 10) {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          resolve(value.trim());
          return;
        }
        if (byte === 3) { stdin.setRawMode(false); process.stdout.write('\n'); process.exit(130); }
        if (byte === 127 || byte === 8) { value = value.slice(0, -1); continue; }
        value += String.fromCharCode(byte);
      }
    };
    stdin.on('data', onData);
  });
}

/**
 * 多人协作补齐：B clone 项目后执行。
 * 缺技能自动装公共 .agents/skills；宿主缺 lm-spec 网关服务则按保存目标或当前宿主写一条；缺凭据 warn。
 * 完成后重建 .cache。
 */
async function commandSetup(root: string, parsed: ParsedArgs, selection?: { skills: string[]; mcps: string[] }): Promise<void> {
  const previewOnly = hasFlag(parsed.flags, 'preview');
  const catalog = await loadCatalog(root);
  const context = await loadProjectContext(root);
  const teamConfig = await readYaml(await projectPath(root, '.spec/config.yaml'));
  const teamResources = (teamConfig.resources ?? {}) as PlainObject;
  const mergedMcps = selection?.mcps ?? (Array.isArray(teamResources.mcps) ? teamResources.mcps : []) as string[];
  const mergedSkills = selection?.skills ?? (Array.isArray(teamResources.skills) ? teamResources.skills : []) as string[];
  const mcpMode = ((context.config.resources as PlainObject | undefined)?.mcpMode as string | undefined) ?? 'local';
  const actions: string[] = [];
  const warnings: string[] = [];
  let availableMcps: string[] = [];

  // lm-spec 是每个项目的必备公共技能；更新统一的项目无关内容，不依赖 resources.skills。
  const lmSpecSkill = await renderLmSpecSkillContent({
    flows: context.config.flows.enabled,
    defaultFlow: context.config.flows.default,
    docsRoot: context.docsRoot,
    featuresMode: context.config.features!.mode,
  }, { skills: mergedSkills, mcps: mergedMcps });
  const lmSpecSkillFile = path.join(sharedSkillsRoot(), 'lm-spec', 'SKILL.md');
  if (lmSpecSkill === null) warnings.push('包内公共技能模板 assets/skills/lm-spec/SKILL.md 缺失，未同步 lm-spec 技能');
  else if (previewOnly) actions.push(`拟同步公共 lm-spec 技能到 ${path.dirname(lmSpecSkillFile)}`);
  else {
    await mkdir(path.dirname(lmSpecSkillFile), { recursive: true });
    await writeFile(lmSpecSkillFile, lmSpecSkill, 'utf8');
    actions.push(`公共 lm-spec 技能已同步到 ${path.dirname(lmSpecSkillFile)}`);
  }

  // 1. 缺技能按合并配置的 resources.skillInstall 补装（config.yaml 团队默认，user.yaml 可覆盖）；未配置时默认公共目录。
  const configuredSkills = mergedSkills.filter(name => name !== 'lm-spec');
  const probe = await probeResources(root, configuredSkills, []);
  const setupSkillTarget: SkillInstallTarget = ((context.config.resources as PlainObject | undefined)?.skillInstall === 'project') ? 'project' : 'shared';
  for (const skill of probe.skills.filter(item => item.missing)) {
    if (catalog.bundledSkills[skill.name]) { warnings.push(`技能 ${skill.name} 随应用分发，请自行安装对应应用`); continue; }
    if (previewOnly) { actions.push(`拟安装技能 ${skill.name} 到${setupSkillTarget === 'shared' ? '公共' : '项目'} .agents/skills`); continue; }
    try {
      const preview = await previewSkillInstall(root, skill.name, setupSkillTarget);
      await applySkillInstall(root, preview);
      actions.push(`技能 ${skill.name} 已安装到 ${preview.targetDir}`);
    } catch (error) {
      warnings.push(`技能 ${skill.name} 安装失败：${(error as Error).message}`);
    }
  }

  // 2. MCP 接入：gateway 模式宿主写一条 lm-spec 网关服务；local 模式逐项写入可自动配置的缺失服务。
  // 目标取合并配置 resources.mcpTargets（config.yaml 团队默认，user.yaml 个人覆盖）。
  const saved = {
    mcpTargets: (((context.config.resources as PlainObject | undefined)?.mcpTargets as { agent: McpAgent; scope: McpScope; profile?: string }[] | undefined) ?? []),
  };
  let setupTargets = saved.mcpTargets;
  if (mcpMode === 'gateway') {
    if (!setupTargets.length) {
      const host = detectHost().host;
      const agent = host === 'dsh' ? 'dsh' : host === 'vscode-agent' ? 'copilot' : 'codex';
      const registry = await loadAgents(root);
      const definition = registry.agents[agent];
      if (definition) {
        const scope: McpScope = definition.project ? 'project' : 'shared';
        setupTargets = [{ agent, scope, ...(agent === 'dsh' ? { profile: definition.defaultProfile ?? 'default' } : {}) }];
        warnings.push(`未保存 MCP 配置目标，按当前宿主推断为 ${agent}/${scope}；可用 lm-spec config user 固化`);
      }
    }
    for (const target of setupTargets) {
      for (const expandedTarget of await expandMcpConfigTargets(root, target)) {
        const preview = await previewMcpConfig(root, 'lm-spec', expandedTarget.agent, expandedTarget.scope, expandedTarget.profile);
        if (preview.alreadyConfigured) { actions.push(`${preview.target.display} 已有 lm-spec 服务，未重复写入`); continue; }
        if (!preview.content) { warnings.push(preview.manual ?? `无法写入 ${preview.target.display}`); continue; }
        if (previewOnly) { actions.push(`拟写入 lm-spec 网关服务到 ${preview.target.display}`); continue; }
        await applyMcpConfig(root, preview);
        actions.push(`lm-spec 网关服务已写入 ${preview.target.file}`);
      }
    }
  } else {
    if (!setupTargets.length && mergedMcps.length) {
      const host = detectHost().host;
      const detectedAgent: McpAgent | undefined = host === 'dsh' ? 'dsh' : host === 'vscode-agent' ? 'copilot' : undefined;
      const configuredAgent = context.config.agents?.default;
      const fallbackAgent = detectedAgent ?? (['codex', 'copilot', 'dsh'].includes(configuredAgent) ? configuredAgent as McpAgent : undefined);
      const registry = await loadAgents(root);
      const definition = fallbackAgent ? registry.agents[fallbackAgent] : undefined;
      if (fallbackAgent && definition) {
        setupTargets = [{ agent: fallbackAgent, scope: definition.project ? 'project' : 'shared', ...(fallbackAgent === 'dsh' ? { profile: definition.defaultProfile ?? 'default' } : {}) }];
        warnings.push(`未保存 MCP 配置目标，按当前宿主或 agents.default 推断为 ${fallbackAgent}/${setupTargets[0].scope}`);
      }
    }
    if (mergedMcps.length && !setupTargets.length) warnings.push('缺少 resources.mcpTargets，无法同步 local MCP；执行 lm-spec config user 保存 MCP 配置目标后重试');
    for (const mcp of mergedMcps) {
      if (!setupTargets.length) break;
      for (const target of setupTargets) {
        let expandedTargets: { agent: McpAgent; scope: McpScope; profile?: string }[];
        try { expandedTargets = await expandMcpConfigTargets(root, target); }
        catch (error) { warnings.push(`MCP ${mcp} 目标 ${target.agent}/${target.scope} 检查失败：${(error as Error).message}`); continue; }
        for (const expandedTarget of expandedTargets) {
          let preview: McpConfigPreview;
          try { preview = await previewMcpConfig(root, mcp, expandedTarget.agent, expandedTarget.scope, expandedTarget.profile); }
          catch (error) { warnings.push(`MCP ${mcp} 目标 ${expandedTarget.agent}/${expandedTarget.scope} 检查失败：${(error as Error).message}`); continue; }
          if (preview.alreadyConfigured) { actions.push(`${preview.target.display} 已有 MCP ${mcp}，未覆盖`); continue; }
          if (!preview.content) { warnings.push(preview.manual ?? `MCP ${mcp} 无法自动写入 ${preview.target.display}`); continue; }
          if (previewOnly) { actions.push(`拟写入 MCP ${mcp} 到 ${preview.target.display}`); continue; }
          try {
            const result = await applyMcpConfig(root, preview);
            actions.push(`MCP ${mcp} 已写入 ${result.file}`);
          } catch (error) {
            warnings.push(`MCP ${mcp} 写入失败：${(error as Error).message}`);
          }
        }
      }
    }
  }

  const configuredSkillProbe = await probeResources(root, configuredSkills, [], { mcpMode: 'local' });
  const availableSkills = configuredSkillProbe.skills.filter(item => !item.missing).map(item => item.name);
  async function configuredAtSelectedTargets(name: string): Promise<boolean> {
    if (!setupTargets.length) return false;
    let checked = 0;
    let configured = 0;
    for (const target of setupTargets) {
      let expandedTargets: { agent: McpAgent; scope: McpScope; profile?: string }[];
      try { expandedTargets = await expandMcpConfigTargets(root, target); }
      catch { return false; }
      for (const expandedTarget of expandedTargets) {
        checked++;
        try {
          const preview = await previewMcpConfig(root, name, expandedTarget.agent, expandedTarget.scope, expandedTarget.profile);
          if (preview.alreadyConfigured || (previewOnly && Boolean(preview.content))) configured++;
        } catch { /* 无法核实的目标不算本机可用 */ }
      }
    }
    return checked > 0 && configured === checked;
  }
  if (mcpMode === 'gateway') {
    const hasGateway = await configuredAtSelectedTargets('lm-spec');
    if (hasGateway) {
      const proxyable = new Set(Object.values(catalog.mcps).filter(item => item.proxy).map(item => item.name));
      availableMcps = mergedMcps.filter(name => proxyable.has(name));
    }
  } else {
    for (const name of mergedMcps) if (await configuredAtSelectedTargets(name)) availableMcps.push(name);
  }

  if (!previewOnly) {
    const userResources = await previewUserResources(root, { skills: availableSkills, mcps: availableMcps });
    const savedUserResources = await applyUserResources(root, userResources);
    actions.push(...savedUserResources.changes.map(change => `个人资源清单已同步：${change}`));
  } else {
    actions.push(`拟同步到 .spec/user.yaml：技能 ${availableSkills.join('、') || '无'}；MCP ${availableMcps.join('、') || '无'}`);
  }

  // 3. 凭据就绪检查只在 gateway 模式有意义：local 模式凭据由宿主自己管理。
  if (mcpMode === 'gateway') {
    const { credentialStatuses } = await import('../credentials/index.js');
    const statuses = await credentialStatuses(catalog);
    for (const status of statuses.filter(item => mergedMcps.includes(item.name) && !item.ready)) {
      warnings.push(`服务 ${status.name} 缺少凭据 ${status.keys.filter(k => k.source === 'missing').map(k => k.key).join('、')}；执行 lm-spec login ${status.name}`);
    }
  }

  // 4. 重建缓存。user.yaml 的 resources.skills/mcps 已更新为本机实际可用资源。
  if (!previewOnly) {
    const cache = await refreshCache(root);
    actions.push(`缓存已重建：${cache.configPath}`);
  }
  const resources = await probeResources(root, [...new Set([...mergedSkills, 'lm-spec'])], mergedMcps, { mcpMode: mcpMode === 'gateway' ? 'gateway' : 'local' });
  output({ message: previewOnly ? 'setup 预览（未写盘）' : 'setup 完成', actions, warnings, resources });
}

/** 查看宿主清单：各 agent 把 MCP 配在哪、用什么格式。mcp config 与探测都读这份文件。 */
async function commandAgents(root: string, parsed: ParsedArgs): Promise<void> {
  const registry = await loadAgents(root);
  const id = parsed.positional[0];
  if (id) {
    const found = registry.agents[id];
    if (!found) throw new Error(`宿主清单 ${registry.file} 中没有 ${id}；可用：${Object.keys(registry.agents).join('、')}`);
    output({ file: registry.file, ...found });
    return;
  }
  output({
    file: registry.file,
    agents: Object.values(registry.agents),
    projectFallbacks: registry.projectFallbacks,
    message: 'mcp config 按这里的 project/shared 决定写哪个文件，探测按同样位置读服务名。项目 .spec/agents.yaml 可覆盖，LM_SPEC_AGENTS 可指定其他文件。',
  });
}

/** MCP 声明可写成服务名字符串，也可写成 { server, tools, required }；字符串按可选处理。 */
function mcpDeclarations(node: PlainObject): { server: string; required: boolean }[] {
  const declarations: { server: string; required: boolean }[] = [];
  for (const item of node.prerequisites?.mcp ?? []) {
    if (typeof item === 'string') { if (item) declarations.push({ server: item, required: false }); continue; }
    if (typeof item?.server === 'string' && item.server) declarations.push({ server: item.server, required: Boolean(item.required) });
  }
  return declarations;
}

/**
 * 输出分层合并后的生效配置：config.yaml 被 user.yaml 覆盖后的结果。
 * 只做配置解析，不探测技能、MCP 与适配器（那是 doctor 的职责），供 AI 直接取用而不必自己读两个文件合并。
 */
async function commandConfig(root: string, parsed: ParsedArgs, readOnly = false): Promise<void> {
  const context = await loadProjectContext(root);
  const cache = readOnly ? { configPath: CONFIG_CACHE_PATH, flowPaths: [] as string[] } : await refreshCache(root);
  const view = {
    workspace: root,
    legacy: context.legacy,
    flows: context.config.flows,
    features: { mode: context.config.features?.mode, dir: context.featuresDir },
    docsRoot: context.docsRoot,
    designsDir: context.designsDir,
    templatesDir: context.templatesDir,
    resources: context.config.resources ?? {},
    agentsDefault: context.config.agents?.default,
    variables: context.variables,
    cache,
  };
  if (hasFlag(parsed.flags, 'json')) { output(view); return; }
  output([
    `工作区：${root}`,
    `启用流程：${view.flows.enabled.join('、')}（默认 ${view.flows.default}）`,
    `功能说明：${view.features.mode}，目录 ${view.features.dir}`,
    `文档根目录：${view.docsRoot}；需求目录 ${view.designsDir}；模板目录 ${view.templatesDir}`,
    `可用技能：${(view.resources.skills as string[] | undefined)?.join('、') || '无'}；MCP：${(view.resources.mcps as string[] | undefined)?.join('、') || '无'}`,
    `默认执行宿主：${view.agentsDefault ?? '未配置'}`,
    `缓存：${view.cache.configPath}；流程 ${view.cache.flowPaths.join('、') || '无'}`,
    ...(view.legacy ? ['提示：配置为旧单层格式，运行 lm-spec init 迁移到分层格式。'] : []),
  ].join('\n'));
}

/** user config 依赖新版分层 user.yaml；旧格式或缺失时直接提示迁移，避免向导走完才失败。 */
async function requireVersionedUserLayer(root: string): Promise<void> {
  const file = await projectPath(root, '.spec/user.yaml');
  let raw: PlainObject;
  try { raw = await readYaml(file); }
  catch (error: any) {
    const code = error?.code ?? error?.cause?.code;
    if (code === 'ENOENT') { await readYaml(await projectPath(root, '.spec/config.yaml')); return; }
    throw error;
  }
  if (raw.version !== 2) throw new Error('.spec/user.yaml 是旧格式，请先执行 lm-spec init 迁移后保存资源位置');
}

async function commandDoctor(root: string): Promise<void> {
  const issues: { level: 'error' | 'warn'; code: string; message: string }[] = [];
  let context: Awaited<ReturnType<typeof loadProjectContext>>;
  try { context = await loadProjectContext(root); }
  catch (error: any) { output({ healthy: false, issues: [{ level: 'error', code: 'L01', message: error.message }] }); process.exitCode = 1; return; }
  if (context.config.features?.mode !== 'page' && context.config.features?.mode !== 'module') issues.push({ level: 'error', code: 'L01', message: '生效配置缺少 features.mode，请重新初始化或确认文档组织方式' });
  const pageSourceRoot = context.config.output.features.pageSourceRoot;
  if (context.config.features?.mode === 'page' && pageSourceRoot) {
    try { await projectPath(root, pageSourceRoot); } catch (error: any) { issues.push({ level: 'error', code: 'L01', message: `页面源码根目录无效: ${error.message}` }); }
  }
  if (context.legacy) issues.push({ level: 'warn', code: 'L01', message: '配置为旧单层格式，建议运行 lm-spec init 迁移到分层格式（config.yaml 团队公共 + user.yaml 个人覆盖，user.yaml 不进 Git）' });
  const host = detectHost();
  const declaredSkills = new Set<string>();
  const declaredMcps = new Set<string>();
  const declarations: { flow: string; node: string; kind: 'skill' | 'mcp'; name: string; required: boolean }[] = [];
  for (const name of context.config.flows.enabled) {
    const flow = applyNodeResources(await loadFlow(root, name, context.config.variables ?? {}, context.config), name, context.config);
    for (const node of flow.nodes) {
      for (const skill of node.prerequisites?.skills ?? []) {
        if (typeof skill !== 'string' || !skill) continue;
        declaredSkills.add(skill);
        declarations.push({ flow: name, node: node.id, kind: 'skill', name: skill, required: true });
      }
      for (const mcp of mcpDeclarations(node)) {
        declaredMcps.add(mcp.server);
        declarations.push({ flow: name, node: node.id, kind: 'mcp', name: mcp.server, required: mcp.required });
      }
    }
  }
  const resourcesConfig = (context.config.resources ?? {}) as PlainObject;
  const configuredResourceSkills = Array.isArray(resourcesConfig.skills) ? [...new Set(resourcesConfig.skills.filter((name: unknown): name is string => typeof name === 'string' && name.length > 0))] : [];
  const configuredSkills = [...new Set([...configuredResourceSkills, 'lm-spec'])];
  const configuredMcps = Array.isArray(resourcesConfig.mcps) ? [...new Set(resourcesConfig.mcps.filter((name: unknown): name is string => typeof name === 'string' && name.length > 0))] : [];
  for (const name of configuredSkills) declaredSkills.add(name);
  for (const name of configuredMcps) declaredMcps.add(name);
  const doctorMode = ((context.config.resources as PlainObject | undefined)?.mcpMode as 'gateway' | 'local' | undefined) ?? 'local';
  const resources: ResourceProbe = await probeResources(root, [...declaredSkills], [...declaredMcps], { mcpMode: doctorMode });
  const missingSkills = new Set(resources.skills.filter(item => item.missing).map(item => item.name));
  const missingMcps = new Set(resources.mcps.filter(item => item.missing).map(item => item.name));
  const missingReported = new Set<string>();
  for (const name of configuredSkills) {
    if (!missingSkills.has(name)) continue;
    missingReported.add(`skill/${name}`);
    const source = configuredResourceSkills.includes(name) ? '生效配置 resources.skills 中的技能' : '默认公共技能';
    issues.push({ level: 'error', code: 'L06', message: `${source} ${name} 不存在：已查 ${path.join(projectSkillsRoot(root), name, 'SKILL.md')} 与 ${path.join(sharedSkillsRoot(), name, 'SKILL.md')}` });
  }
  for (const name of configuredMcps) {
    if (!missingMcps.has(name)) continue;
    missingReported.add(`mcp/${name}`);
    issues.push({ level: 'error', code: 'L06', message: doctorMode === 'gateway'
      ? `生效配置 resources.mcps 中的 MCP ${name} 无法经网关代理（清单未登记或不支持代理）；实际查过的位置见 resources.searched`
      : `生效配置 resources.mcps 中的 MCP ${name} 在宿主配置中没有该服务；实际查过的位置见 resources.searched` });
  }
  const reported = new Set<string>();
  for (const item of declarations) {
    const key = `${item.flow}/${item.node}/${item.kind}/${item.name}`;
    if (reported.has(key)) continue;
    reported.add(key);
    const configured = item.kind === 'skill' ? configuredResourceSkills : configuredMcps;
    if (!configured.includes(item.name)) {
      issues.push({ level: 'error', code: 'L06', message: `流程 ${item.flow} 节点 ${item.node} 引用的${item.kind === 'skill' ? '技能' : 'MCP'} ${item.name} 不在本机生效 resources 清单中，执行缓存会排除该依赖；运行 lm-spec setup 补齐本机资源，或检查 .spec/user.yaml` });
      continue;
    }
    if (item.kind === 'skill' && missingSkills.has(item.name)) {
      if (missingReported.has(`skill/${item.name}`)) continue;
      missingReported.add(`skill/${item.name}`);
      issues.push({ level: 'error', code: 'L06', message: `流程 ${item.flow} 节点 ${item.node} 声明的技能 ${item.name} 在本机不存在：已查 ${path.join(projectSkillsRoot(root), item.name, 'SKILL.md')} 与 ${path.join(sharedSkillsRoot(), item.name, 'SKILL.md')}。请运行 lm-spec setup 补齐本机资源；团队流程声明会保留，缓存只包含本机可用资源` });
      continue;
    }
    if (item.kind === 'mcp' && missingMcps.has(item.name)) {
      if (missingReported.has(`mcp/${item.name}`)) continue;
      missingReported.add(`mcp/${item.name}`);
      const mode = ((context.config.resources as PlainObject | undefined)?.mcpMode as string | undefined) ?? 'local';
      issues.push({ level: 'error', code: 'L06', message: mode === 'gateway'
        ? `流程 ${item.flow} 节点 ${item.node} 声明的 MCP ${item.name} 无法经网关代理（清单未登记或不支持代理）：请补进清单或改用 local 模式，实际查过的位置见 resources.searched`
        : `流程 ${item.flow} 节点 ${item.node} 声明的 MCP ${item.name} 在 Agent 配置中没有该服务名：请运行 lm-spec setup 按团队配置补齐，或手工配置后运行 lm-spec update user；实际查过的位置见 resources.searched。团队流程声明保留，缓存只包含本机可用资源` });
      continue;
    }
    if (item.kind === 'mcp' && !item.required) continue;
    const registered: unknown[] = context.config.flowResources?.[item.flow]?.nodes?.[item.node]?.[item.kind === 'skill' ? 'skills' : 'mcp'] ?? [];
    if (!registered.some(entry => entry === item.name || (entry && typeof entry === 'object' && (entry as PlainObject)[item.kind === 'skill' ? 'name' : 'server'] === item.name))) issues.push({ level: 'warn', code: 'L06', message: `流程 ${item.flow} 节点 ${item.node} 声明的${item.kind === 'skill' ? '技能' : '必需 MCP'} ${item.name} 已存在，但 config.yaml 的 flowResources 未登记，建议 lm-spec update template --flow ${item.flow}` });
  }
  const adapters = { copilot: createAdapterSafe('copilot'), dsh: createAdapterSafe('dsh') };
  output({
    healthy: !issues.some(issue => issue.level === 'error'),
    workspace: root,
    host,
    flows: context.config.flows,
    docsRoot: context.docsRoot,
    features: { mode: context.config.features?.mode, dir: context.featuresDir },
    resources,
    adapters,
    issues,
  });
  if (issues.some(issue => issue.level === 'error')) process.exitCode = 1;
}

function createAdapterSafe(kind: 'copilot' | 'dsh'): PlainObject {
  try { const adapter = createAdapter(kind); return { kind, capabilities: adapter.capabilities }; }
  catch (error: any) { return { kind, capabilities: null, error: error.message }; }
}

async function commandStart(root: string, parsed: ParsedArgs): Promise<void> {
  const slug = parsed.positional[0];
  if (!slug) throw new Error('start 需要 <slug>');
  validName(slug, '需求标识');
  const base = await loadProjectContext(root);
  const flow = flagValue(parsed.flags, 'flow') ?? base.config.flows.default;
  const context = await createDesignContext(root, slug, flow, flagValue(parsed.flags, 'date'));
  const nodes: FlowNode[] = context.flow.nodes.map(node => ({ id: node.id, type: node.type, dependsOn: node.dependsOn ?? [] }));
  const relative = await ledgerPath(context);
  const title = flagValue(parsed.flags, 'title') ?? slug;
  const requested = flagValue(parsed.flags, 'level');
  if (requested && !['full', 'lightweight'].includes(requested)) throw new Error('level 只能是 full 或 lightweight');
  const judged = classifyChange(context.flow, `${title} ${flagValue(parsed.flags, 'note') ?? ''}`);
  const level = requested ?? judged.level;
  const levelSource = requested ? '命令行显式指定' : judged.source;
  await mkdir(context.designDir, { recursive: true });
  for (const dir of [context.config.output.design.tasksDir ?? 'tasks', 'results', 'reworks', 'evidence', 'assets']) await mkdir(await projectPath(root, path.posix.join(context.designRef, dir)), { recursive: true });
  // 旧流程可能仍声明 spec 路径；只为这些流程创建旧目录，保留已定制流程兼容。
  const flowText = JSON.stringify(context.flow);
  if (flowText.includes('{specDir}') || flowText.includes('{designDir}/spec/') || flowText.includes('{changeDir}/spec/')) await mkdir(await projectPath(root, path.posix.join(context.designRef, context.config.output.design.specDir ?? 'spec')), { recursive: true });
  const plan = mergePlan(context.flow, level);
  const ledger = await runOperation(root, relative, { type: 'initialize', designId: context.designId, flow: context.flowName, nodes, level, title, ...plan });
  const entryRelative = path.posix.join(context.designRef, context.config.output.design.entry ?? 'index.md');
  const entryAbsolute = await projectPath(root, entryRelative);
  await mkdir(path.dirname(entryAbsolute), { recursive: true });
  // 入口文件只记本次需求的定位信息；文档骨架随节点产出，见 dispatch 简报。
  await writeFile(entryAbsolute, `# ${title}\n\n- 流程：${context.flowName}\n- 需求级别：${level}（${levelSource}${judged.matched.length ? `；命中 ${judged.matched.join('、')}` : ''}）\n`, { encoding: 'utf8', flag: 'wx' });
  const view = deriveFlowView(ledger, context.flow);
  output({ message: `需求已创建：${context.designId}`, ledgerPath: relative, entryFile: entryRelative, level, levelSource, matched: judged.matched, mergedApprovals: plan.mergedApprovals, flowStatus: view.flowStatus, next: view.nextActions });
}

/** CJK 名称按字符数 padEnd 会错位，按东亚宽度补齐空格。 */
function padDisplay(value: string, width: number): string {
  let columns = 0;
  for (const char of value) columns += /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(char) ? 2 : 1;
  return value + ' '.repeat(Math.max(1, width - columns));
}

async function renderStatus(root: string, context: DesignContext): Promise<void> {
  const { ledger } = await currentLedger(root, context);
  const view = deriveFlowView(ledger, context.flow);
  const lines = [
    `需求：${context.designId}    流程：${context.flowName}    级别：${ledger.level ?? 'full'}    流程状态：${view.flowStatus}`,
    '',
    ...view.nodes.map(node => {
      const suffix = node.tasks.length ? `任务 ${node.tasks.length}（${node.tasks.map(task => task.status).join('/')}）` : (node.hint || '');
      return `${padDisplay(node.name, 24)}${padDisplay(node.status, 12)}${suffix}`;
    }),
    ...ledger.tasks.filter(task => task.status === 'running' && currentRun(task)?.status === 'starting').map(task => `任务 ${task.id} 启动结果未确认（${currentRun(task)?.id}）；请检查宿主，勿重复派发。`),
    '',
    '下一步：',
    ...(view.nextActions.length ? view.nextActions.map(action => `  ${action}`) : ['  无待办；可 lm-spec task check']),
  ];
  output(lines.join('\n'));
}

async function commandNext(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'next', 0);
  const { ledger } = await currentLedger(root, context);
  const limit = Number(flagValue(parsed.flags, 'limit') ?? 3);
  const view = deriveFlowView(ledger, context.flow);
  const actionable = view.nodes.filter(node => ['ready', 'waiting'].includes(node.status)).slice(0, Number.isFinite(limit) ? limit : 3);
  output({ flowStatus: view.flowStatus, nodes: actionable, nextActions: view.nextActions });
}

async function commandApproval(root: string, parsed: ParsedArgs, approved: boolean): Promise<void> {
  const command = approved ? 'confirm' : 'reject';
  const target = requirePosition(parsed, 0, command, approved ? '<node> 与 --design <slug>' : '<node> --reason "..." --design <slug>');
  const context = await resolveDesign(root, { ...parsed, positional: [] }, command);
  const relative = await ledgerPath(context);
  await syncNodeStatuses(root, context, relative);
  const note = approved ? requireValue(parsed.flags, 'note', 'confirm') : requireValue(parsed.flags, 'reason', 'reject');
  const wanted = target.split(',').map(item => item.trim()).filter(Boolean);
  if (!approved && wanted.length > 1) throw new Error('reject 一次只能拒绝一个确认点，请分别执行');
  let ledger;
  const names: string[] = [];
  for (const item of wanted) {
    const node = context.flow.nodes.find(candidate => candidate.id === item || candidate.name === item);
    if (!node) throw new Error(`流程 ${context.flowName} 中不存在节点：${item}`);
    ledger = await runOperation(root, relative, { type: 'confirm', nodeId: node.id, approved, note, actor: flagValue(parsed.flags, 'actor') });
    names.push(node.name ?? node.id);
    if (!approved) {
      output({ message: `确认不通过：${node.name ?? node.id}`, rollbackHint: node.onReject ? `按流程声明回退到 ${node.onReject}；旧结论需由主 Agent 重新核对` : '流程未声明 onReject，由主 Agent 决定回退范围', ledger });
      return;
    }
  }
  output({ message: `已确认：${names.join('、')}`, next: deriveFlowView(ledger!, context.flow).nextActions });
}

async function commandTaskAdd(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'task add');
  const nodeId = requirePosition(parsed, 0, 'task add', '<node> --title "..." --design <slug>');
  const node = context.flow.nodes.find(item => item.id === nodeId);
  if (!node) throw new Error(`流程 ${context.flowName} 中不存在节点 ${nodeId}`);
  // agent 与 check 都由执行者产出结果并回写结论；approval 用 confirm，doc 用 feature apply。
  if (!['agent', 'check'].includes(node.type)) throw new Error(`节点 ${nodeId} 类型为 ${node.type}，不能派发任务：approval 用 confirm，doc 用 feature preview / apply`);
  const relative = await ledgerPath(context);
  await syncNodeStatuses(root, context, relative);
  const ledger = await readLedger(await projectPath(root, relative));
  const view = deriveFlowView(ledger, context.flow);
  const nodeView = view.nodes.find(item => item.id === nodeId);
  if (!nodeView || !['ready', 'running'].includes(nodeView.status)) throw new Error(`节点 ${nodeId} 当前为 ${nodeView?.status ?? 'pending'}，前置未满足，不能建任务`);
  const title = requireValue(parsed.flags, 'title', 'task add');
  const taskId = flagValue(parsed.flags, 'id') ?? nextTaskId(ledger);
  validName(taskId, '任务 ID');
  const dependsOn = (flagValue(parsed.flags, 'depends-on') ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const resources = (flagValue(parsed.flags, 'resource') ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const writeScope = (flagValue(parsed.flags, 'write-scope') ?? '').split(',').map(item => item.trim()).filter(Boolean);
  const resultFile = taskResultPath(context, taskId, 1);
  const taskFile = path.posix.join(context.designRef, context.config.output.design.tasksDir ?? 'tasks', `${taskId}.md`);
  const taskAbsolute = await projectPath(root, taskFile);
  await mkdir(path.dirname(taskAbsolute), { recursive: true });
  const taskDraft = { id: taskId, title, resultFile, attempt: 1, execution: {} };
  await writeFile(taskAbsolute, await taskBrief(context, node, taskDraft, ledger.title), { encoding: 'utf8', flag: 'wx' });
  const executor = flagValue(parsed.flags, 'agent') ?? 'auto';
  const created = await runOperation(root, relative, {
    type: 'addTask',
    // 优先级：命令行指定 → 节点声明 → 流程 defaults → 项目配置 → dsh。
    task: {
      id: taskId, nodeId, title, dependsOn, resultFile, resources, writeScope, task: taskFile,
      execution: { mode: hasFlag(parsed.flags, 'manual') ? 'inline' : 'subagent', agent: executor, parallel: hasFlag(parsed.flags, 'parallel') },
    },
  });
  output({ message: `任务已登记：${taskId}`, taskFile, resultFile, ledgerRevision: created.revision });
}

async function commandTaskList(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'task list');
  const { ledger } = await currentLedger(root, context);
  const status = flagValue(parsed.flags, 'status');
  const tasks = ledger.tasks.filter(task => !status || task.status === status);
  output(tasks.map(task => ({ id: task.id, node: task.nodeId, title: task.title, status: task.status, runId: currentRun(task)?.id ?? null, reworkCount: taskReworkCount(task), resultFile: task.resultFile, session: taskSession(task) ?? null, diagnostic: task.diagnostic ?? null })));
}

async function commandTaskShow(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'task show');
  const taskId = requirePosition(parsed, 0, 'task show', '<taskId>');
  const { ledger } = await currentLedger(root, context);
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  const content = task.task ? await readFile(await projectPath(root, task.task), 'utf8') : await taskBrief(context, context.flow.nodes.find(node => node.id === task.nodeId)!, task as unknown as PlainObject, ledger.title);
  output({ task, brief: content });
}

/** 适配器参数取项目配置 agents 段：dsh 的 profile/permissionMode、copilot 的 command。 */
function adapterOptions(context: DesignContext, kind: string): PlainObject {
  const agents = (context.config.agents ?? {}) as PlainObject;
  if (kind === 'dsh') {
    const dsh = (agents.dsh ?? {}) as PlainObject;
    return { profile: typeof dsh.profile === 'string' ? dsh.profile : undefined, permissionMode: typeof dsh.permissionMode === 'string' ? dsh.permissionMode : undefined };
  }
  const copilot = (agents.copilot ?? {}) as PlainObject;
  return { command: typeof copilot.command === 'string' ? copilot.command : undefined };
}

async function commandDispatch(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'dispatch');
  const taskId = requirePosition(parsed, 0, 'dispatch', '<taskId>');
  const relative = await ledgerPath(context);
  await syncNodeStatuses(root, context, relative);
  const ledger = await runOperation(root, relative, { type: 'dispatchIntent', taskId });
  const task = ledger.tasks.find(item => item.id === taskId)!;
  const runId = currentRun(task)?.id;
  const node = context.flow.nodes.find(item => item.id === task.nodeId)!;
  // 执行者优先级：--agent 显式 > 当前宿主（在 DSH 里用 DSH 子代理，在 VS Code/Copilot 里用 Copilot）> 任务登记值。
  const hostKind = detectHost().host;
  const hostExecutor = hostKind === 'dsh' ? 'dsh' : undefined;
  const kind = flagValue(parsed.flags, 'agent') ?? (task.execution?.agent && task.execution.agent !== 'auto' ? task.execution.agent : undefined) ?? hostExecutor ?? (task.execution ? undefined : task.executor);
  const briefRelative = task.task ?? path.posix.join(context.designRef, 'briefs', `${taskId}.md`);
  const briefAbsolute = await projectPath(root, briefRelative);
  await mkdir(path.dirname(briefAbsolute), { recursive: true });
  if (!task.task) await writeFile(briefAbsolute, await taskBrief(context, node, task as unknown as PlainObject, ledger.title), 'utf8');
  const files = [briefRelative, ...(task.resources ?? []).map(item => path.posix.isAbsolute(item) ? item : path.posix.join(context.designRef, item))];
  const prompt = `请执行 lm-spec 任务 ${taskId}，完整简报见 ${briefAbsolute}。完成后必须在工作区 ${root} 内执行 lm-spec task submit ${taskId} --design ${context.designId}${runId ? ` --run-id ${runId}` : ''} 回写结构化结论，不要只在对话里说明结果。`;
  if (hasFlag(parsed.flags, 'manual')) {
    await runOperation(root, relative, { type: 'markRunning', taskId, runId, sessionRef: { kind: 'manual', launchedAt: new Date().toISOString(), host: detectHost().host } });
    output({ message: `已标记为内联执行：${taskId}`, runId, briefFile: briefRelative, note: `主会话按任务说明执行；完成后使用 --run-id ${runId ?? '<运行ID>'} 提交，再由主 Agent review。` });
    return;
  }
  if (!kind) { const reason = '无法确认当前 Agent，请使用 --agent 指定 copilot 或 dsh'; await runOperation(root, relative, { type: 'block', taskId, reason }); throw new Error(reason); }
  let adapter: ReturnType<typeof createAdapter>;
  try { adapter = createAdapter(kind, adapterOptions(context, kind)); }
  catch (error: any) { await runOperation(root, relative, { type: 'block', taskId, reason: `适配器不可用：${error.message}` }); throw error; }
  let launch: Awaited<ReturnType<typeof adapter.start>>;
  try {
    launch = await adapter.start({ workspaceRoot: root, prompt, files, sessionId: taskSession(task)?.sessionId });
  } catch (error: any) {
    // 启动异常不能让任务停在 running，否则账本与宿主状态不一致。
    const reason = `启动失败：${error instanceof Error ? error.message : String(error)}`;
    await runOperation(root, relative, { type: 'block', taskId, reason });
    output({ message: `任务未启动：${taskId}`, reason, briefFile: briefRelative, note: '任务已记为 blocked；确认宿主可用后 lm-spec resume 继续，或重新派发。' });
    process.exitCode = 1;
    return;
  }
  if (launch.status !== 'started') {
    const reason = launch.reason ?? '宿主返回未启动';
    await runOperation(root, relative, { type: 'block', taskId, reason });
    output({ message: `任务未启动：${taskId}`, reason, briefFile: briefRelative });
    process.exitCode = 1;
    return;
  }
  const sessionRef = { kind: launch.session?.kind ?? kind, sessionId: launch.session?.id, launchedAt: new Date().toISOString(), host: detectHost().host };
  await runOperation(root, relative, { type: 'markRunning', taskId, runId, sessionRef });
  output({ message: `已派发：${taskId}`, runId, executor: kind, briefFile: briefRelative, sessionRef, note: '启动成功不等于任务完成；等待子 Agent 回写 submit，主 Agent 再用 review 判定 reviewed。' });
}

async function commandSubmit(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'submit', '<taskId>');
  const context = await resolveDesign(root, parsed, 'submit');
  const relative = await ledgerPath(context);
  const ledger = await readLedger(await projectPath(root, relative));
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  const runId = flagValue(parsed.flags, 'run-id');
  if (task.attempt === undefined && !runId) throw new Error('submit 需要 --run-id <本次运行 ID>；请从派发结果取得');
  let verdict: Verdict;
  if (flagValue(parsed.flags, 'verdict')) {
    const file = flagValue(parsed.flags, 'verdict')!;
    const raw = await readJsonFile(root, file, '结论文件');
    verdict = { status: raw.status, summary: raw.summary ?? '', reason: raw.reason ?? '', artifacts: raw.artifacts };
  } else {
    verdict = {
      status: requireValue(parsed.flags, 'status', 'submit') as Verdict['status'],
      summary: flagValue(parsed.flags, 'summary') ?? '',
      reason: flagValue(parsed.flags, 'reason') ?? '',
      artifacts: (flagValue(parsed.flags, 'artifact') ?? '').split(',').map(item => item.trim()).filter(Boolean),
    };
  }
  const node = context.flow.nodes.find(item => item.id === task.nodeId)!;
  const declaredOutputs = verdict.status === 'succeeded'
    ? nodeOutputPaths(context, node, { nodeId: node.id, taskId: task.id, attempt: String(taskAttempt(task)), nodeEvidence: evidencePath(context, node.id) }).filter(item => !/\{|\}/.test(item))
    : [];
  const updated = await runOperation(root, relative, { type: 'submit', taskId, runId, attempt: task.attempt, verdict, expectedOutputs: declaredOutputs });
  const current = updated.tasks.find(item => item.id === taskId)!;
  output({ message: `回写结果：${current.status}`, taskId, runId, diagnostic: current.diagnostic ?? null, nextHint: current.status === 'completed' ? `等待主 Agent 执行 lm-spec task review ${taskId} --pass|--rework` : current.diagnostic });
  if (current.status === 'blocked') process.exitCode = 1;
}

async function commandReview(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'review', '<taskId> --pass|--rework --note "..."');
  const context = await resolveDesign(root, parsed, 'review');
  const passed = hasFlag(parsed.flags, 'pass');
  if (!passed && !hasFlag(parsed.flags, 'rework')) throw new Error('review 需要 --pass 或 --rework');
  const relative = await ledgerPath(context);
  const ledger = await readLedger(await projectPath(root, relative));
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  const note = requireValue(parsed.flags, 'note', 'review');
  const attempt = taskReworkCount(task) + 1;
  let reworkContent: string | undefined;
  if (!passed) {
    const template = await resolveTemplate(root, context.templatesDir, 'rework');
    if (template) {
      reworkContent = renderTemplate(template.content, {
        taskId, taskTitle: String(task.title ?? ''), resultFile: String(task.resultFile ?? ''),
        attempt: String(attempt), reviewNote: note,
        nextResultFile: task.execution ? task.resultFile : taskResultPath(context, taskId, taskAttempt(task) + 1),
      }).text;
    }
  }
  const configuredRework = task.execution ? reworkPath(context, taskId, taskReworkCount(task) + 2) : reworkPath(context, taskId, attempt);
  const updated = await runOperation(root, relative, { type: 'review', taskId, passed, actor: flagValue(parsed.flags, 'actor') ?? 'main', note, reworkFile: passed ? undefined : configuredRework, reworkContent });
  const current = updated.tasks.find(item => item.id === taskId)!;
  if (passed) { output({ message: `审查通过：${taskId}`, status: current.status, next: deriveFlowView(updated, context.flow).nextActions }); return; }
  const reworkFile = current.reworks?.find(item => item.id === current.currentRework)?.task ?? current.iterations?.at(-1)?.reworkFile;
  output({ message: `已生成返工要求：${taskId}`, reworkFile, status: current.status, nextHint: `确认能续接原会话后执行 lm-spec task rework ${taskId}` });
}

async function commandRework(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'rework', '<taskId> --design <slug>');
  const context = await resolveDesign(root, parsed, 'rework');
  const relative = await ledgerPath(context);
  const ledger = await readLedger(await projectPath(root, relative));
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  if (task.status !== 'rework_requested') throw new Error(`任务 ${taskId} 当前为 ${task.status}，没有待执行的返工`);
  const session = taskSession(task);
  const kind = session?.kind === 'dsh-headless' ? 'dsh' : session?.kind === 'copilot-chat' ? 'copilot' : session?.kind ?? task.execution?.agent ?? task.executor ?? '';
  const reworkFile = task.reworks?.find(item => item.id === task.currentRework)?.task ?? task.iterations?.at(-1)?.reworkFile ?? reworkPath(context, taskId, taskReworkCount(task));
  const node = context.flow.nodes.find(item => item.id === task.nodeId);
  const maxAttempts = node?.maxAttempts ?? context.flow.defaults?.maxAttempts ?? 3;
  if (kind === 'manual') {
    const manualResult = flagValue(parsed.flags, 'result') ?? (task.execution ? task.resultFile : taskResultPath(context, taskId, taskAttempt(task) + 1));
    const updated = await runOperation(root, relative, { type: 'rework', taskId, maxAttempts, resumeConfirmed: true, resultFile: manualResult });
    const current = updated.tasks.find(item => item.id === taskId)!;
    if (current.status === 'blocked') { output({ message: `返工已暂停：${taskId}`, reason: current.diagnostic }); process.exitCode = 1; return; }
    const runId = currentRun(current)?.id;
    await runOperation(root, relative, { type: 'markRunning', taskId, runId, sessionRef: taskSession(current)! });
    output({ message: `返工已交主会话执行：${taskId}`, runId, resultFile: current.resultFile, reworkFile, note: `按返工要求修订后使用 --run-id ${runId ?? '<运行ID>'} 重新 submit。` });
    return;
  }
  if (!session) {
    await runOperation(root, relative, { type: 'block', taskId, reason: '原任务没有会话记录，无法确认应续接哪个会话' });
    output({ message: `返工已暂停：${taskId}`, reason: '原任务没有会话记录，无法确认应续接哪个会话', note: 'CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  if (!['copilot-chat', 'dsh-headless'].includes(session.kind) || !session.sessionId?.trim()) {
    const reason = `原任务会话 ${session.kind || '未知'} 没有可核验的会话 ID，无法确认续接目标`;
    await runOperation(root, relative, { type: 'block', taskId, reason });
    output({ message: `返工已暂停：${taskId}`, reason, options: ['回到原宿主会话人工处理返工'], note: 'CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  let adapter: ReturnType<typeof createAdapter>;
  try { adapter = createAdapter(kind, adapterOptions(context, kind)); } catch (error: any) { await runOperation(root, relative, { type: 'block', taskId, reason: `适配器不可用：${error.message}` }); throw error; }
  if (!adapter.supports('resume')) {
    await runOperation(root, relative, { type: 'block', taskId, reason: `${kind} 不支持续接原会话，需人工决定` });
    output({ message: `返工已暂停：${taskId}`, reason: `${kind} 当前无法确认续接原会话`, options: ['人工在原会话中处理返工'], note: 'CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  const prompt = `请继续 lm-spec 任务 ${taskId}，返工要求见 ${path.resolve(root, reworkFile)}，修复后更新结果文件并执行 lm-spec task submit。`;
  const resume = await adapter.resume({ workspaceRoot: root, prompt, session: { kind: session?.kind ?? kind, id: session?.sessionId, workspaceRoot: root } });
  const resumedSession = resume.status === 'started' ? resume.session : undefined;
  const sessionMatches = resumedSession?.kind === session.kind
    && resumedSession?.id?.trim() === session.sessionId?.trim();
  if (resume.status !== 'started' || resume.resumeVerified !== true || !sessionMatches) {
    const reason = resume.status !== 'started'
      ? (resume.reason ?? '续接失败')
      : '适配器已启动，但没有返回可核验的原会话续接结果';
    await runOperation(root, relative, { type: 'block', taskId, reason });
    output({ message: `返工未启动：${taskId}`, reason, note: '未生成新的运行记录，CLI 不会自动新建会话替代原任务。' });
    process.exitCode = 1;
    return;
  }
  const resultFile = flagValue(parsed.flags, 'result') ?? (task.execution ? task.resultFile : taskResultPath(context, taskId, taskAttempt(task) + 1));
  const updated = await runOperation(root, relative, { type: 'rework', taskId, maxAttempts, resumeConfirmed: true, resultFile });
  const current = updated.tasks.find(item => item.id === taskId)!;
  await runOperation(root, relative, { type: 'markRunning', taskId, sessionRef: taskSession(current)! });
  output({ message: `返工已续接：${taskId}`, runId: currentRun(current)?.id, resultFile: current.resultFile, reworkFile });
}

/** 阻塞任务在补齐条件后回到 running；不重发已执行过、可能带副作用的任务。 */
async function commandResume(root: string, parsed: ParsedArgs): Promise<void> {
  const taskId = requirePosition(parsed, 0, 'resume', '<taskId> --note "补齐了什么"');
  const context = await resolveDesign(root, parsed, 'resume');
  const relative = await ledgerPath(context);
  const ledger = await readLedger(await projectPath(root, relative));
  const task = ledger.tasks.find(item => item.id === taskId);
  if (!task) throw new Error(`任务不存在：${taskId}`);
  if (task.status !== 'blocked') throw new Error(`任务 ${taskId} 当前为 ${task.status}，只有 blocked 任务可以恢复`);
  const note = requireValue(parsed.flags, 'note', 'resume');
  const session = taskSession(task);
  if (!session) throw new Error(`任务 ${taskId} 没有会话记录，无法确认原执行者；请改用 lm-spec task review ${taskId} --rework 或重新建任务`);
  const updated = await runOperation(root, relative, { type: 'markRunning', taskId, sessionRef: session });
  const current = updated.tasks.find(item => item.id === taskId)!;
  output({ message: `已恢复执行：${taskId}`, runId: currentRun(current)?.id, status: current.status, resultFile: current.resultFile, previousDiagnostic: task.diagnostic ?? null, resumeNote: note, nextHint: '阻塞原因消除后按原 resultFile 执行 submit；不要改写历史迭代文件。' });
}

async function commandFeature(root: string, parsed: ParsedArgs): Promise<void> {
  const action = parsed.positional[0];
  if (!['preview', 'apply'].includes(action)) throw new Error('feature 需要 preview 或 apply');
  const input = {
    pagePath: flagValue(parsed.flags, 'page'),
    module: flagValue(parsed.flags, 'module'),
    feature: flagValue(parsed.flags, 'feature'),
    content: flagValue(parsed.flags, 'file') ? await readFile(await projectPath(root, flagValue(parsed.flags, 'file')!), 'utf8') : flagValue(parsed.flags, 'content'),
  };
  const stateFile = path.join(root, '.spec', 'feature-preview.json');
  if (action === 'preview') {
    const preview = await previewFeature(root, input as Record<string, string>);
    await writeFile(stateFile, JSON.stringify(preview, null, 2), 'utf8');
    output({ message: '功能说明变更预览；确认后执行 lm-spec feature apply', ...preview });
    return;
  }
  const preview = JSON.parse(await readFile(stateFile, 'utf8')) as FeaturePreview;
  const applied = await applyFeature(root, preview, true);
  // 功能说明已落库：把当前需求的 doc 节点推进为 reviewed，否则流程无法走到交付。
  const advanced: string[] = [];
  let advanceNote: string | undefined;
  try {
    const context = await resolveDesign(root, parsed, 'feature apply');
    const relative = await ledgerPath(context);
    const ledger = await syncNodeStatuses(root, context, relative);
    const pending = ledger.nodes.filter(node => node.type === 'doc' && node.status === 'ready');
    for (const node of pending) {
      await runOperation(root, relative, { type: 'docApplied', nodeId: node.id, targets: [applied.target] });
      advanced.push(node.id);
    }
    if (!pending.length) advanceNote = '当前需求没有待落库的 doc 节点，功能说明已写入但流程状态未变化';
  } catch (error) {
    // 没有需求上下文时只写功能说明；其余失败要提示，避免流程静默卡住。
    advanceNote = `功能说明已写入，但未能推进流程节点：${error instanceof Error ? error.message : String(error)}`;
  }
  output({ ...applied, ...(advanced.length ? { advancedNodes: advanced } : {}), ...(advanceNote ? { note: advanceNote } : {}) });
}

async function commandCheck(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'check', 0);
  const relative = await ledgerPath(context);
  let ledger: Ledger;
  const findings: { level: 'error' | 'warn'; code: string; message: string }[] = [];
  try { ledger = await syncNodeStatuses(root, context, relative); }
  catch (error: any) { output({ passed: false, findings: [{ level: 'error', code: 'L01', message: error.message }] }); process.exitCode = 1; return; }
  const absoluteLedger = await projectPath(root, relative);
  try { await readLedger(absoluteLedger); } catch (error: any) { findings.push({ level: 'error', code: 'L01', message: error.message }); ledger = { ...ledger, tasks: [], nodes: [] }; }

  const view = deriveFlowView(ledger, context.flow);
  if (!ledger.tasks.length && !view.nodes.some(node => ['confirmed', 'waiting'].includes(node.status))) findings.push({ level: 'error', code: 'L02', message: '账本中没有任何任务记录，流程尚未执行' });
  for (const node of view.nodes) {
    if (node.status === 'running') findings.push({ level: 'error', code: 'L02', message: `节点 ${node.name} 仍有 running 任务未回写结论；中断后需先核对结果文件与宿主会话，不自动重发` });
    else if (['blocked', 'failed'].includes(node.status)) findings.push({ level: 'error', code: 'L02', message: `节点 ${node.name} 处于 ${node.status}${node.tasks.find(task => task.diagnostic)?.diagnostic ? `：${node.tasks.find(task => task.diagnostic)!.diagnostic}` : ''}` });
    else if (node.type === 'approval' && ['pending', 'ready', 'rejected'].includes(node.status)) findings.push({ level: 'error', code: 'L02', message: `确认节点 ${node.name} 尚未确认（${node.status}）` });
    else if (node.type !== 'approval' && ['pending', 'ready'].includes(node.status)) findings.push({ level: 'error', code: 'L02', message: `节点 ${node.name} 尚无结果（${node.status}）` });
  }

  for (const task of ledger.tasks) {
    if (!['completed', 'reviewed'].includes(task.status)) continue;
    const absolute = await projectPath(root, task.resultFile);
    let text = '';
    try { text = await readFile(absolute, 'utf8'); } catch { findings.push({ level: 'error', code: 'L03', message: `任务 ${task.id} 的结果文件缺失：${task.resultFile}` }); continue; }
    if (!text.trim()) findings.push({ level: 'error', code: 'L03', message: `任务 ${task.id} 的结果文件为空：${task.resultFile}` });
    if (!task.verdict || !['succeeded', 'blocked', 'failed'].includes(task.verdict.status)) findings.push({ level: 'error', code: 'L10', message: `任务 ${task.id} 缺少有效结构化结论` });
    for (const dependency of task.dependsOn) {
      const prior = ledger.tasks.find(item => item.id === dependency);
      if (!prior) findings.push({ level: 'error', code: 'L04', message: `任务 ${task.id} 依赖 ${dependency} 不存在` });
      else if (prior.status !== 'reviewed') findings.push({ level: 'error', code: 'L04', message: `任务 ${task.id} 的前置 ${dependency} 为 ${prior.status}，尚未 reviewed` });
    }
    for (const artifact of task.verdict?.artifacts ?? []) {
      try { await projectPath(root, artifact); await readFile(await projectPath(root, artifact), 'utf8'); }
      catch { findings.push({ level: 'warn', code: 'L10', message: `任务 ${task.id} 结论声明的产出无法读取：${artifact}` }); }
    }
  }

  for (const node of view.nodes.filter(item => item.type === 'approval')) {
    if (node.status === 'waiting') findings.push({ level: 'error', code: 'L05', message: `确认节点 ${node.name} 尚未有结论` });
    if (['ready', 'running', 'pending'].includes(node.status) && ledger.tasks.some(task => task.nodeId === node.dependsOn[0] && task.status === 'reviewed')) findings.push({ level: 'warn', code: 'L05', message: `确认节点 ${node.name} 需要人工确认` });
    if (['confirmed', 'rejected'].includes(node.status)) {
      const recorded = ledger.nodes.find(item => item.id === node.id);
      if (!recorded?.decisionNote) findings.push({ level: 'warn', code: 'L05', message: `确认节点 ${node.name} 已判为 ${node.status}，但账本没有留确认理由，无法回溯依据` });
      else if (!recorded.decidedBy) findings.push({ level: 'warn', code: 'L05', message: `确认节点 ${node.name} 有确认理由但未记录确认人，无法回溯是谁放行` });
    }
  }

  for (const node of context.flow.nodes) {
    if (!node.outputs?.length) continue;
    for (const task of ledger.tasks.filter(item => item.nodeId === node.id && ['completed', 'reviewed'].includes(item.status))) {
      const variables = { nodeId: node.id, taskId: task.id, attempt: String(taskAttempt(task)), nodeEvidence: evidencePath(context, node.id) };
      for (const declared of nodeOutputPaths(context, node, variables)) {
        if (/\{|\}/.test(declared)) { findings.push({ level: 'warn', code: 'L09', message: `节点 ${node.id} 的产出路径含无法解析的占位符：${declared}` }); continue; }
        try {
          if (!(await readFile(await projectPath(root, declared), 'utf8')).trim()) throw new Error('empty');
        } catch (error: any) {
          findings.push({ level: 'warn', code: 'L09', message: `节点 ${node.id} 声明的产出缺失或为空：${declared}${error?.message === 'empty' ? '（内容为空）' : ''}` });
        }
      }
    }
  }

  for (const node of context.flow.nodes) {
    for (const mcp of mcpDeclarations(node)) {
      if (mcp.required && ledger.tasks.some(task => task.nodeId === node.id && task.status === 'blocked' && task.diagnostic?.includes('MCP'))) findings.push({ level: 'warn', code: 'L06', message: `节点 ${node.id} 的必需 MCP ${mcp.server} 在执行中缺失` });
    }
    // sources 声明了必填记录字段时，逐条核对已完成任务的结果文件是否出现这些字段名。
    const requiredSources = (node.sources ?? []).filter((source: PlainObject) => source.required && Array.isArray(source.record) && source.record.length);
    if (requiredSources.length) {
      const finished = ledger.tasks.filter(task => task.nodeId === node.id && ['completed', 'reviewed'].includes(task.status));
      for (const task of finished) {
        let text: string;
        try { text = await readFile(await projectPath(root, task.resultFile), 'utf8'); }
        catch { continue; } // 结果文件缺失由 L03 报告，这里不重复。
        for (const source of requiredSources) {
          const missing = source.record.filter((field: string) => !text.includes(String(field)));
          if (missing.length) findings.push({ level: 'warn', code: 'L12', message: `任务 ${task.id} 的 ${source.kind} 来源缺少记录字段：${missing.join('、')}` });
        }
      }
    }
    if (node.batches?.length && ledger.tasks.filter(task => task.nodeId === node.id && task.status === 'running').length > 1) findings.push({ level: 'warn', code: 'L11', message: `节点 ${node.id} 存在多个 running 任务，请核对是否在已确认的并行批次内` });
    if (node.mergeChecks?.length && ledger.tasks.some(task => task.nodeId === node.id && task.status === 'reviewed')) findings.push({ level: 'warn', code: 'L13', message: `节点 ${node.id} 声明了合流检查项，请确认每个批次结束后均有记录` });
  }

  const passed = !findings.some(finding => finding.level === 'error');
  if (hasFlag(parsed.flags, 'report') && flagValue(parsed.flags, 'report') === 'md') {
    output([`# lm-spec task check：${context.designId}`, '', `- 结论：${passed ? '通过' : '不通过'}`, `- 流程状态：${view.flowStatus}`, '', ...findings.map(finding => `- [${finding.level}] ${finding.code} ${finding.message}`)].join('\n'));
  } else {
    output({ designId: context.designId, flowStatus: view.flowStatus, passed, findings });
  }
  if (!passed) process.exitCode = 1;
}

/**
 * 清除 lm-spec init 生成的文件和内容：项目 .spec、AGENTS.md 标记段、项目外公共技能。
 * 默认只预览，加 --yes 才执行；删 .spec 时若含 .gitnexus 索引一并注销 GitNexus 注册表。
 */
/** 预览展示用：去掉 baseline/content，避免把整篇 AGENTS.md 原文打印到终端。 */
function describeCleanPreview(preview: CleanPreview): Omit<CleanPreview, 'agentsMd'> & { agentsMd: { path: string; action: string; note: string } } {
  const { agentsMd, ...rest } = preview;
  return { ...rest, agentsMd: { path: agentsMd.path, action: agentsMd.action, note: agentsMd.note } };
}

async function commandClean(root: string, parsed: ParsedArgs): Promise<void> {
  const preview: CleanPreview = await previewClean(root, { keepShared: hasFlag(parsed.flags, 'keep-shared') });
  if (preview.empty) { output({ message: '没有可清除内容', plan: describeCleanPreview(preview) }); return; }
  if (hasFlag(parsed.flags, 'preview')) { output({ message: '以下为拟清除内容，去掉 --preview 即执行删除。公共技能位于用户目录，删除会影响本机所有 lm-spec 项目。', plan: describeCleanPreview(preview) }); return; }
  const result = await applyClean(root, preview);
  output({ message: '清理完成', ...result });
}

/**
 * 归档：计算归档目标路径并展示计划，首版不自动移动文件。
 */
async function commandArchive(root: string, parsed: ParsedArgs): Promise<void> {
  const context = await resolveDesign(root, parsed, 'archive', 0);
  const archive = context.config.output.archive;
  if (!archive?.enabled) { output({ message: '归档未启用', hint: '在 .spec/config.yaml 设置 output.archive.enabled: true 后重试' }); return; }
  const { ledger } = await currentLedger(root, context);
  const view = deriveFlowView(ledger, context.flow);
  if (view.flowStatus !== 'completed') { output({ message: '流程未完成，不能归档', flowStatus: view.flowStatus, pending: view.nodes.filter(node => !['reviewed', 'confirmed'].includes(node.status)).map(node => node.name) }); process.exitCode = 1; return; }
  const variables = { ...nodeVariables(context), date: new Date().toISOString().slice(0, 10), slug: context.designId, designsDir: context.designsDir };
  const target = expandPlaceholders(archive.dir ?? '{designsDir}/archive/{date}-{slug}', variables, 'output.archive.dir');
  output({ message: '归档目标已计算', target, note: '首版仅计算目标路径并展示计划，不自动移动文件；确认后再执行移动，避免误删需求过程记录。' });
}

/**
 * 查看模板：列出可用模板及其来源，或输出指定模板骨架。
 * 证据与功能说明这两类文档不由 dispatch 生成骨架，用这条命令按需取得。
 */
async function commandTemplate(root: string, parsed: ParsedArgs): Promise<void> {
  const base = await loadProjectContext(root);
  const name = parsed.positional[0];
  if (!name) {
    const items = [];
    for (const item of BUILTIN_TEMPLATE_NAMES) {
      const resolved = await resolveTemplate(root, base.templatesDir, item);
      items.push({ name: item, source: resolved?.source ?? '缺失' });
    }
    output({ templatesDir: base.templatesDir, templates: items, note: `在 ${base.templatesDir}/<名称>.md 放同名文件即可覆盖内置模板` });
    return;
  }
  const resolved = await resolveTemplate(root, base.templatesDir, name);
  if (!resolved) throw new Error(`模板 ${name} 不存在；可用模板：${BUILTIN_TEMPLATE_NAMES.join('、')}`);
  const provided: PlainObject = {};
  for (const pair of flagValue(parsed.flags, 'var')?.split(',') ?? []) {
    const index = pair.indexOf('=');
    if (index > 0) provided[pair.slice(0, index).trim()] = pair.slice(index + 1).trim();
  }
  const rendered = renderTemplate(resolved.content, { ...base.variables, templatesDir: base.templatesDir, date: today(), ...provided });
  // 取骨架时直接输出 Markdown，便于重定向到目标文件；元信息走 stderr。
  if (hasFlag(parsed.flags, 'json')) output({ name, source: resolved.source, unresolved: rendered.unresolved, content: rendered.text });
  else {
    process.stderr.write(`模板 ${name} 来源：${resolved.source}${rendered.unresolved.length ? `；未替换占位符 ${rendered.unresolved.join('、')}` : ''}\n`);
    process.stdout.write(rendered.text);
  }
}

/**
 * 交互式保存技能与 MCP 的写入位置，或沿用已有配置。
 * 只改 .spec/user.yaml，不安装技能、不写宿主配置；后续命令读取这些默认值执行。
 */
async function commandUserConfig(root: string): Promise<void> {
  await requireVersionedUserLayer(root);
  const tui = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const io: WizardIO & { close(): void } = tui ? createTuiIO(root, { stepIndex: 1, stepTotal: 1, title: '' }) : createTextIO();
  io.log(tui
    ? 'lm-spec config user：保存技能与 MCP 写入位置；Esc 取消。'
    : 'lm-spec config user：按顺序回答；输入 back 回上一步、goto <编号> 跳转、steps 查看进度。');
  const registry = await loadAgents(root);
  // 默认值取合并配置：user.yaml 个人层覆盖 config.yaml 团队默认（换机器 clone 后团队目标仍在）。
  const saved = await readLayered(root)
    .then(result => {
      const resources = (result.config.resources ?? {}) as PlainObject;
      return {
        mcpTargets: Array.isArray(resources.mcpTargets) ? resources.mcpTargets as { agent: McpAgent; scope: McpScope; profile?: string }[] : [],
        ...(resources.skillInstall === 'project' || resources.skillInstall === 'shared' ? { skillInstall: resources.skillInstall } : {}),
        ...(resources.mcpMode === 'gateway' || resources.mcpMode === 'local' ? { mcpMode: resources.mcpMode } : {}),
      };
    })
    .catch(() => ({ mcpTargets: [] as { agent: McpAgent; scope: McpScope; profile?: string }[] }));

  const steps: WizardStep[] = [
    {
      id: 'reuse', title: '沿用配置', active: () => true,
      ask: async () => {
        const merged = await readLayered(root).then(result => result.config).catch(() => null);
        const summary = merged
          ? `技能 ${(merged.resources?.skills as string[] | undefined)?.join('、') || '无'}；MCP ${(merged.resources?.mcps as string[] | undefined)?.join('、') || '无'}`
          : '当前没有可用合并配置';
        io.log(`当前合并配置：${summary}`);
        return { reuse: await io.choose('是否直接沿用当前 config 的技能与 MCP 配置', [
          { value: 'yes', label: '直接沿用，只保存 skillInstall 与 mcpTargets' },
          { value: 'no', label: '不沿用，继续走 init 的技能与 MCP 流程并写入 user.yaml' },
        ]) };
      },
    },
    {
      id: 'agents', title: 'Agent 工具', active: () => true,
      ask: async () => {
        const options = Object.values(registry.agents).map((item: AgentDefinition) => item.id);
        const defaults = options.filter(item => saved.mcpTargets.some(target => target.agent === item));
        return { agents: await io.multi('选择用于保存 MCP 写入位置的 Agent 工具', options, defaults) };
      },
    },
    {
      id: 'skillInstall', title: '技能安装位置', active: () => true,
      ask: async (_io, state) => {
        // 默认值取合并配置：个人层优先，其次 config.yaml 团队默认（换机器 clone 后仍在）。
        const mergedSkill = await readLayered(root)
          .then(result => (result.config.resources as PlainObject | undefined)?.skillInstall)
          .catch(() => undefined);
        const savedSkill = (saved as { skillInstall?: string }).skillInstall ?? (mergedSkill === 'shared' || mergedSkill === 'project' ? mergedSkill : undefined);
        const ordered = savedSkill === 'shared'
          ? [{ value: 'shared', label: '安装到公共 .agents/skills' }, { value: 'project', label: '安装到项目 .agents/skills' }]
          : [{ value: 'project', label: '安装到项目 .agents/skills' }, { value: 'shared', label: '安装到公共 .agents/skills' }];
        return { skillInstall: await io.choose('选择技能安装位置', ordered) as SkillInstallTarget };
      },
    },
    {
      id: 'mcpMode', title: 'MCP 接入方式', active: () => true,
      ask: async () => {
        const savedMode = (saved as { mcpMode?: string }).mcpMode ?? 'local';
        const options = [
          { value: 'local', label: '本地配置：逐个 MCP 写入宿主配置（现有方式）' },
          { value: 'gateway', label: '聚合网关：宿主只配一条 lm-spec 服务，工具经网关取得' },
        ].sort((left, right) => (left.value === savedMode ? -1 : right.value === savedMode ? 1 : 0));
        return { mcpMode: await io.choose('MCP 如何接入宿主', options) };
      },
    },
    {
      id: 'agentTargets', title: 'MCP 配置位置', active: state => Array.isArray(state.values.agents) && (state.values.agents as string[]).length > 0,
      ask: async (_io, state) => {
        const selections = state.values.agents as string[];
        const targets: { agent: McpAgent; scope: McpScope; profile?: string }[] = [];
        for (const agentId of selections) {
          const definition = registry.agents[agentId];
          if (!definition) continue;
          const savedTarget = saved.mcpTargets.find(target => target.agent === agentId);
          const scopes = [
            ...(definition.project ? [{ value: 'project', label: `${definition.display} 项目配置` }] : []),
            ...(definition.shared ? [{ value: 'shared', label: `${definition.display} 用户配置` }] : []),
          ].sort((left, right) => (left.value === savedTarget?.scope ? -1 : right.value === savedTarget?.scope ? 1 : 0));
          if (!scopes.length) { io.log(`${definition.display} 没有可用的 MCP 配置位置，请检查 agents.yaml。`); continue; }
          const scope = await io.choose(`选择 ${definition.display} 的 MCP 配置位置`, scopes) as McpScope;
          const template = scope === 'project' ? definition.project : definition.shared;
          let profile: string | undefined;
          if (template?.includes('{profile}')) {
            profile = await io.input(`${definition.display} profile`, savedTarget?.profile ?? definition.defaultProfile);
          }
          targets.push({ agent: agentId, scope, ...(profile ? { profile } : {}) });
        }
        return { targets: targets.length ? targets : saved.mcpTargets };
      },
    },
    {
      id: 'previewSelection', title: '接入资源', active: state => state.values.reuse === 'no',
      ask: async (_io, state) => {
        const context = await loadProjectContext(root);
        const catalog = await loadCatalog(root);
        const declaredSkills = new Set<string>();
        const declaredMcps = new Set<string>();
        for (const flowName of context.config.flows.enabled) {
          for (const node of context.flows[flowName].nodes) {
            for (const skill of node.prerequisites?.skills ?? []) if (typeof skill === 'string' && skill) declaredSkills.add(skill);
            for (const mcp of mcpDeclarations(node)) declaredMcps.add(mcp.server);
          }
        }
        // 与 init 向导同口径：只列流程推荐 + 清单顶层技能，嵌套子技能随父技能安装。
        const topLevelSkills = Object.values(catalog.skills).filter(entry => !entry.path.includes('/')).map(entry => entry.name);
        const options = [...new Set([...declaredSkills, ...topLevelSkills])];
        const mcpOptions = [...new Set([...declaredMcps, ...Object.keys(catalog.mcps)])];
        return {
          skills: await io.multi('选择要接入的技能', options, [...declaredSkills]),
          mcps: await io.multi('选择要接入的 MCP', mcpOptions, [...declaredMcps]),
        };
      },
    },
    {
      id: 'confirm', title: '预览确认', active: () => true,
      ask: async (_io, state) => {
        const basePreview: ResourceConfigPreview = await previewResourceConfig(root, registry.agents, {
          skillInstall: state.values.skillInstall as SkillInstallTarget,
          mcpTargets: state.values.targets as { agent: McpAgent; scope: McpScope; profile?: string }[],
          mcpMode: (state.values.mcpMode as 'gateway' | 'local') ?? 'local',
        });
        const resourcePreview = state.values.reuse === 'no'
          ? await previewUserResources(root, { skills: state.values.skills as string[], mcps: state.values.mcps as string[] })
          : null;
        const preview = resourcePreview
          ? { ...resourcePreview, config: basePreview.config, selectedResources: { ...resourcePreview.selectedResources, mcpTargets: basePreview.config.mcpTargets } }
          : basePreview;
        io.log('\nuser config 预览（不安装技能、不写宿主配置）：');
        io.log(JSON.stringify({ file: preview.path, skillInstall: basePreview.config.skillInstall, mcpMode: basePreview.config.mcpMode, mcpTargets: basePreview.config.mcpTargets, selectedResources: resourcePreview?.selectedResources ?? null, changes: preview.changes, warnings: preview.warnings }, null, 2));
        return { preview, confirmed: await io.confirm('是否保存资源写入位置') };
      },
    },
  ];

  try {
    const state = await runSteps(steps, io);
    if (state.values.confirmed !== true) { io.log('已取消保存；资源写入位置保持不变。'); return; }
    const chosenPreview = state.values.preview as ResourceConfigPreview;
    const result = chosenPreview.selectedResources.skills !== null || chosenPreview.selectedResources.mcps !== null
      ? await applyUserResources(root, chosenPreview)
      : await applyResourceConfig(root, chosenPreview);
    const basePreview: ResourceConfigPreview = await previewResourceConfig(root, registry.agents, {
      skillInstall: chosenPreview.config.skillInstall,
      mcpTargets: chosenPreview.config.mcpTargets,
      mcpMode: chosenPreview.config.mcpMode,
    });
    await applyResourceConfig(root, basePreview);
    if (state.values.reuse === 'no') {
      await commandSetup(root, { positional: [], flags: {} } as ParsedArgs, {
        skills: state.values.skills as string[],
        mcps: state.values.mcps as string[],
      });
    } else {
      const cache = await refreshCache(root, { cacheFlow: await loadProjectContext(root).then(context => context.config.flows.default) });
      output({ message: '资源写入位置已保存', ...result, skillInstall: state.values.skillInstall as SkillInstallTarget, mcpTargets: state.values.targets, cache });
    }
  } catch (error) {
    if (error instanceof WizardCancel) { io.log('已取消保存；资源写入位置保持不变。'); return; }
    throw error;
  } finally {
    io.close();
  }
}

/** update 先同步流程索引，再按生效配置补齐资源；预览不写盘。 */
async function commandUpdate(root: string, parsed: ParsedArgs, scope: 'all' | 'user' | 'template' | 'config' = 'all'): Promise<void> {
  const previewOnly = hasFlag(parsed.flags, 'preview');
  if (scope !== 'user') {
    const result = await syncBidirectional(root, scope === 'config' ? 'config' : 'template', { flow: flagValue(parsed.flags, 'flow'), preview: previewOnly });
    if (previewOnly || scope !== 'all') output({ message: previewOnly ? '流程资源同步预览' : '流程资源已同步', ...result });
  }
  if (scope !== 'template' && scope !== 'config') await commandSetup(root, parsed);
  else if (!previewOnly) output({ message: '缓存已重建', ...await refreshCache(root) });
}

const COMMANDS: Record<string, (root: string, parsed: ParsedArgs) => Promise<void>> = {
  init: commandInit,
  config: async (root, parsed) => {
    const sub = parsed.positional.shift();
    if (sub === 'user') return commandUserConfig(root);
    if (!sub) return commandConfig(root, parsed);
    throw new Error('config 需要 user');
  },
  update: async (root, parsed) => {
    const sub = parsed.positional.shift();
    if (sub && sub !== 'user' && sub !== 'template' && sub !== 'config') throw new Error('update 需要 user|template|config');
    await commandUpdate(root, parsed, sub === 'user' ? 'user' : sub === 'template' ? 'template' : sub === 'config' ? 'config' : 'all');
  },
  view: async (root, parsed) => {
    const sub = parsed.positional.shift();
    if (sub === 'config') return commandConfig(root, parsed, true);
    if (sub === 'update') return commandUpdate(root, { ...parsed, flags: { ...parsed.flags, preview: true } });
    if (sub === 'catalog') return commandCatalog(root, parsed);
    if (sub === 'agents') return commandAgents(root, parsed);
    if (sub === 'credentials') return commandCredentials(root, { ...parsed, positional: ['list'] });
    throw new Error('view 需要 config|update|catalog|agents|credentials');
  },
  serve: async (root, parsed) => {
    if (parsed.positional.shift() !== 'mcp') throw new Error('serve 需要 mcp');
    return commandMcpServe(root, parsed);
  },
  login: (root, parsed) => commandCredentials(root, { ...parsed, positional: ['login', ...parsed.positional] }),
  doctor: root => commandDoctor(root),
  sync: commandSync,
  catalog: commandCatalog,
  agents: commandAgents,
  mcp: async (root: string, parsed: ParsedArgs) => {
    const sub = parsed.positional.shift();
    if (sub === 'config') { await commandMcpConfig(root, parsed); return; }
    if (sub === 'serve') { await commandMcpServe(root, parsed); return; }
    throw new Error('mcp 需要 config|serve');
  },
  clean: commandClean,
  setup: (root, parsed) => commandUpdate(root, parsed),
  credentials: commandCredentials,
  start: commandStart,
  status: async (root, parsed) => renderStatus(root, await resolveDesign(root, parsed, 'status')),
  next: commandNext,
  confirm: (root, parsed) => commandApproval(root, parsed, true),
  reject: (root, parsed) => commandApproval(root, parsed, false),
  dispatch: commandDispatch,
  submit: commandSubmit,
  review: commandReview,
  rework: commandRework,
  resume: commandResume,
  feature: commandFeature,
  check: commandCheck,
  archive: commandArchive,
  template: commandTemplate,
  user: async (root, parsed) => {
    const sub = parsed.positional.shift();
    if (sub === 'config') { await commandUserConfig(root); return; }
    throw new Error('user 需要 config');
  },
};

const COMMAND_USAGE: Record<string, string[]> = {
  update: ['lm-spec update [user|template|config]', 'template：流程同步到团队配置；config：团队配置同步到流程；user：同步本机资源。'],
  view: ['lm-spec view config|update|catalog|agents|credentials', '查看配置或预览完整更新。'],
  serve: ['lm-spec serve mcp [--servers a,b]'],
  login: ['lm-spec login <服务名>'],
  init: [
    'lm-spec init              交互终端中启动初始化向导；非交互默认直接初始化',
    'lm-spec init --flows a,b --default-flow a --features-mode page|module --docs-root docs',
    '             [--page-source-root src/pages] [--skills x,y] [--mcps a,b]',
    '             [--skill-install project|shared|skip]',
    '             [--agents-md inject|skip] [--templates copy|skip] [--preview]',
    '             [--gitnexus-index yes|no] [--gitnexus-download yes|no] [--gitnexus-storage <项目内相对路径>] [--interactive]',
    '',
    '默认直接写入；加 --preview 只展示拟写入内容而不落盘。config.yaml 作为默认配置会被重写（保留 variables）；新格式 user.yaml 保留个人定制，旧格式升级为分层；AGENTS.md、流程副本与模板已存在时不覆盖。',
    'AGENTS.md 默认注入 lm-spec 管理段：已有文件注入指引，不存在时创建；已有的管理段保持幂等。--agents-md skip 可完全不改 AGENTS.md。',
    'Copilot 用户级 MCP 配置同步到本机所有 VS Code profiles；DSH 等需要 profile 的宿主仍按宿主配置选择。',
    '技能与 MCP 逐项探测本机可用性：resources 是查过的位置，actions 是缺失资源的补齐提示。缺失项保留在团队配置和流程模板中，不写入 user.yaml 可用清单；执行缓存按 user.yaml 过滤。',
    'lm-spec setup / update user 按团队 resources.skills/mcps 补装技能和配置 MCP，并把本机实际可用项同步到 user.yaml。MCP 只检查 Agent 配置中的服务名，不连接服务验证工具。',
    '--skill-install 指定缺失技能补装到哪里：project 装到项目 .agents/skills（默认），shared 装到公共 ~/.agents/skills，skip 不补装。',
    '选择 GitNexus 后，初始化完成时单独询问是否解析；非交互使用 --gitnexus-index yes|no，默认不解析。',
    '默认只用本地已有版本；允许 npm 下载需另选 --gitnexus-download yes。解析使用 gitnexus@1.6.12 analyze --index-only。',
    '索引目录默认沿用 GitNexus 原生位置 <项目根>/.gitnexus，不额外注入变量；这样 clone 后无论跑 init 还是直接 gitnexus analyze 都落在同一目录，多人协作无需约定。',
    '--gitnexus-storage <项目内相对路径> 可把索引改到别处（如 .spec/.gitnexus）；实现是给解析子进程注入 GITNEXUS_STORAGE_PATH，analyze 会把该路径写回全局注册表，之后 CLI 与 MCP 无需再设变量即可定位。',
    '改过位置后项目根若残留旧 .gitnexus，init 只提示手动删除，不自动迁移；注册表在用户主目录，换机器需重新 init。',
    'GitNexus 项目解析期间可能自行联网获取数据库扩展，与 npm 下载选项分开。',
  ],
  config: ['lm-spec config [--json]', '', '输出 .spec/config.yaml 被 .spec/user.yaml 覆盖后的生效配置（流程、功能说明模式、文档目录、可用资源、默认宿主）。', '只解析配置，不探测技能、MCP 与适配器；需要这些用 doctor。默认输出可读文本，--json 输出结构化结果。'],
  setup: [
    'lm-spec setup [--preview]',
    '',
    '同步 config 中的资源。缺失技能按 resources.skillInstall 安装，自动注入并更新公共 lm-spec 技能；',
    'local 模式为可自动配置的缺失 MCP 写入 resources.mcpTargets，已有服务不覆盖；gateway 模式写入一条聚合 MCP。',
    '需凭据或不支持自动配置的 MCP 会提示处理方式；完成后重建缓存并返回资源状态。--preview 只展示拟执行动作。',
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
  doctor: ['lm-spec doctor', '', '检查配置、功能说明模式、默认 lm-spec 技能、生效配置 resources.skills/mcps 与流程节点声明的资源是否真实存在（L06 error）、flowResources 是否漏登记（L06 warn）、旧单层格式是否需迁移，与两个适配器的能力声明；resources 列出技能、MCP 状态及实际查过的位置。'],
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
  sync: ['lm-spec sync [--flow <name>] [--preview]', '', '把流程 YAML 中的技能与 MCP 声明同步到 user.yaml，不改写流程文件。默认直接写入，--preview 只预览。'],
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
    'MCP 记录来源性质与配置写法；lm-spec update user 可据此写入宿主配置，不保存凭据。',
  ],
  mcp: [
    'lm-spec update user <name> --agent <id> [--scope project|shared] [--profile <name>] [--preview]',
    'lm-spec mcp serve [--servers a,b]',
    'lm-spec mcp serve swagger          （兼容旧入口：单独启动内置 Swagger 服务）',
    '',
    '把缺失的 MCP 写入指定宿主配置。--agent 决定写哪个客户端，--scope 决定项目级还是用户级。',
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
  start: ['lm-spec task start <slug> --title "..." [--flow <name>] [--level full|lightweight] [--date YYYY-MM-DD]'],
  status: ['lm-spec task status [--design <slug>]'],
  next: ['lm-spec task next [--limit <n>] [--design <slug>]'],
  confirm: ['lm-spec task confirm <node>[,<node>...] --note "..." [--actor <name>] [--design <slug>]', '', '合并确认点可一次传多个；理由会写入账本作为审计依据。'],
  reject: ['lm-spec task reject <node> --reason "..." [--design <slug>]', '', '一次只能拒绝一个确认点。'],
  task: [
    'lm-spec task start|status|next|confirm|reject|check|archive',
    'lm-spec task dispatch|submit|review|rework|resume <taskId>',
    'lm-spec task add <node> --title "..." [--id task-x] [--depends-on a,b] [--resource f] [--agent copilot|dsh] [--manual] [--parallel --write-scope path,...]',
    'lm-spec task list [--status <state>]',
    'lm-spec task show <taskId>',
    '',
    'agent 与 check 节点可派任务；approval 用 confirm，doc 用 feature preview / apply。',
  ],
  dispatch: ['lm-spec task dispatch <taskId> [--agent copilot|dsh] [--manual]', '', '--manual 交主会话内联执行；任务说明在创建任务时写入 tasks 目录。'],
  submit: [
    'lm-spec task submit <taskId> --run-id <runId> --status succeeded|blocked|failed --summary "..." [--artifact p]',
    'lm-spec task submit <taskId> --run-id <runId> --verdict <file>',
    '',
    'succeeded 要求结果文件存在且非空，并齐全节点声明的 outputs。',
  ],
  review: ['lm-spec task review <taskId> --pass|--rework --note "..." [--actor <name>]', '', '--rework 生成返工文档并把任务转为待返工。'],
  rework: ['lm-spec task rework <taskId> [--result <file>]', '', '能确认续接原会话才继续，否则阻塞并提示。'],
  resume: ['lm-spec resume <taskId> --note "..."', '', 'blocked 任务补齐条件后回到 running，保留原会话标识。'],
  feature: [
    'lm-spec feature preview --module <m> [--feature <f>] --content "..." | --file <f>',
    'lm-spec feature preview --page <pagePath> --content "..."',
    'lm-spec feature apply',
  ],
  check: ['lm-spec task check [--report md|json]', '', '存在 error 级发现时退出码非 0。'],
  archive: ['lm-spec archive', '', '输出归档目标路径与计划，首版不自动移动文件。'],
  template: [
    'lm-spec template                       列出模板及其来源',
    'lm-spec template <name> [--var k=v,..] [--json]',
    '',
    '默认输出 Markdown 骨架，元信息走 stderr；--json 输出结构化结果。',
    '项目 templates.dir 下的同名文件覆盖内置模板。',
  ],
  user: [
    'lm-spec config user',
    '',
    '交互保存技能与 MCP 的默认写入位置到 .spec/user.yaml 的 resources 字段；同时生成 .spec/.cache/config 与 .spec/.cache/flow。',
    '先选择是否沿用当前合并 config：沿用时只保存 skillInstall 与 mcpTargets，并重建默认流程缓存；不沿用时继续 init 的技能与 MCP 选择，确认后整体替换 user.yaml 的 resources.skills/mcps。',
    '后续流程：多选 Agent 工具，选技能安装位置，再为每个 Agent 选择 MCP 配置位置；Copilot 用户配置时选择 VS Code profile，DSH 输入 profile。',
    '本命令不安装技能、不写宿主配置；lm-spec skill install 与 mcp config 后续按这些默认值执行。',
    'mcp config 不带 --agent/--scope 时按全部已保存目标逐个写入；带任一参数时只写显式指定目标。',
  ],
  runtime: [
    'lm-spec runtime          前台常驻运行进程，Ctrl+C 退出',
    'lm-spec runtime stop     停止本工作区的运行进程',
    '',
    '一般由命令按需拉起，连续空闲后自退；移除工作区前建议先 stop。',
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
      add: commandTaskAdd, list: commandTaskList, show: commandTaskShow,
      start: commandStart, status: async (r, p) => renderStatus(r, await resolveDesign(r, p, 'status')),
      next: commandNext, confirm: (r, p) => commandApproval(r, p, true), reject: (r, p) => commandApproval(r, p, false),
      check: commandCheck, archive: commandArchive, dispatch: commandDispatch, submit: commandSubmit,
      review: commandReview, rework: commandRework, resume: commandResume,
    };
    const handler = sub ? handlers[sub] : undefined;
    if (!handler) throw new Error('task 需要 start|status|next|confirm|reject|check|archive|add|list|show|dispatch|submit|review|rework|resume');
    await handler(root, parsed);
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


