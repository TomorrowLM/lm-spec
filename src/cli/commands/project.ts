import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentRun, taskAttempt, taskReworkCount, taskSession } from '../../tasks/state.js';
import { readLedger } from '../../storage/ledger/index.js';
import type { FlowNode, Ledger, Verdict } from '../../storage/ledger/types.js';
import { adapterKinds, createAdapter, detectHost } from '../../adapters/index.js';
import { applyNodeResources, loadFlow, projectPath, readLayered, readYaml, validName, type PlainObject } from '../../project/config/index.js';
import { hasFlag, flagValue, parseArgs, requireValue, workspaceRoot, type ParsedArgs } from '../args.js';
import { deriveFlowView, mergePlan } from '../../controller/flow-state.js';
import { runOperation } from '../../runtime/client.js';
import { runtimeEndpoint } from '../../runtime/index.js';
import { classifyChange, createDesignContext, evidencePath, ledgerPath, loadProjectContext, nodeVariables, openDesign, expandPlaceholders, reworkPath, taskResultPath, today, type DesignContext } from '../../documents/design/context.js';
import { nodeOutputPaths, nodeOutputSpecs } from '../../nodes/outputs.js';
import { previewInit, applyInit, renderLmSpecSkillContent, type InitApplyResult, type InitPreview } from '../../project/init/index.js';
import { applyFeature, previewFeature, type FeaturePreview } from '../../documents/features/index.js';
import { listSharedSkills, projectSkillsRoot, sharedSkillsRoot } from '../../resources/skills/index.js';
import { probeResources } from '../../resources/probe.js';
import { type ResourceProbe } from '../../resources/types.js';
import { previewSkillInstall, applySkillInstall, type SkillInstallApplyResult, type SkillInstallPreview, type SkillInstallTarget } from '../../resources/skills/install.js';
import { loadCatalog } from '../../resources/catalog/index.js';
import { loadAgents, type AgentDefinition } from '../../resources/agents/index.js';
import { previewMcpConfig, expandMcpConfigTargets, applyMcpConfig, type McpAgent, type McpConfigPreview, type McpConfigApplyResult, type McpScope } from '../../mcp/config/index.js';
import { previewResourceConfig, applyResourceConfig, previewUserResources, applyUserResources, type ResourceConfigPreview } from '../../project/config/user-resources.js';
import { refreshCache, CONFIG_CACHE_PATH, FLOW_CACHE_DIR } from '../../project/config/cache.js';
import { afterGitNexusInit, parseGitNexusChoice } from '../wizard/gitnexus.js';
import { initWizard } from '../wizard/init.js';
import { WizardCancel, runSteps, type WizardIO, type WizardStep } from '../wizard/engine.js';
import { createTextIO } from '../wizard/text.js';
import { createTuiIO } from '../wizard/tui.js';
import { applyClean, previewClean, type CleanPreview } from '../../project/clean/index.js';
import { syncCopilotStopHook } from '../../adapters/copilot/hooks/stop.js';

import { output, readJsonFile, syncNodeStatuses, resolveDesign, requirePosition, nextTaskId, currentLedger, taskBrief } from '../shared.js';
export async function commandInit(root: string, parsed: ParsedArgs): Promise<void> {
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

export async function commandSkillInstall(root: string, parsed: ParsedArgs): Promise<void> {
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

export async function commandSkillList(root: string): Promise<void> {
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
export async function commandCatalog(root: string, parsed: ParsedArgs): Promise<void> {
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
export async function commandMcpConfig(root: string, parsed: ParsedArgs): Promise<void> {
  const name = requirePosition(parsed, 0, 'mcp config', '<MCP 名称>');
  const explicitAgent = hasFlag(parsed.flags, 'agent');
  const explicitScope = hasFlag(parsed.flags, 'scope');
  const explicitProfile = hasFlag(parsed.flags, 'profile');
  const previewOnly = hasFlag(parsed.flags, 'preview');
  // 目标优先级：显式 --agent/--scope > 合并配置 resources.mcpTargets（user.yaml 覆盖 config.yaml 团队默认）。
  // 团队默认随 config.yaml 进 Git，换机器 clone 后无需重新执行 config user。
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
export async function commandMcpServe(root: string, parsed: ParsedArgs): Promise<void> {
  const service = parsed.positional[0];
  if (service === 'swagger') {
    const { startSwaggerMcp } = await import('../../mcp/servers/lm-swagger/index.js');
    await startSwaggerMcp();
    return;
  }
  if (service) throw new Error(`mcp serve 不认识 ${service}；不带参数启动聚合网关，或 --servers a,b 指定服务`);
  const serversFlag = flagValue(parsed.flags, 'servers');
  const servers = serversFlag ? serversFlag.split(',').map(item => item.trim()).filter(Boolean) : undefined;
  const { startGateway } = await import('../../mcp/gateway/index.js');
  await startGateway({ root, ...(servers ? { servers } : {}) });
}

/** 凭据管理：全局命令，不依赖项目初始化。login 引导获取 + 真实校验 + 保存；list 只列键名与来源。 */
export async function commandCredentials(root: string, parsed: ParsedArgs): Promise<void> {
  const sub = parsed.positional.shift();
  const { credentialStatuses, verifyCredentials, writeServerCredentials, credentialsFile } = await import('../../mcp/credentials/index.js');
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
export async function promptSecret(prompt: string): Promise<string> {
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
export async function commandSetup(root: string, parsed: ParsedArgs, selection?: { skills: string[]; mcps: string[] }): Promise<void> {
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

  const stopHook = await syncCopilotStopHook(previewOnly);
  if (stopHook.action) actions.push(stopHook.action);
  if (stopHook.warning) warnings.push(stopHook.warning);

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
    const { credentialStatuses } = await import('../../mcp/credentials/index.js');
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
export async function commandAgents(root: string, parsed: ParsedArgs): Promise<void> {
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

import { mcpDeclarations } from '../../mcp/config/declarations.js';
export { mcpDeclarations } from '../../mcp/config/declarations.js';

/**
 * 输出分层合并后的生效配置：config.yaml 被 user.yaml 覆盖后的结果。
 * 只做配置解析，不探测技能、MCP 与适配器（那是 doctor 的职责），供 AI 直接取用而不必自己读两个文件合并。
 */
export async function commandConfig(root: string, parsed: ParsedArgs, readOnly = false): Promise<void> {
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

/** config user 依赖新版分层 user.yaml；旧格式或缺失时直接提示迁移，避免向导走完才失败。 */
export async function requireVersionedUserLayer(root: string): Promise<void> {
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

export async function commandDoctor(root: string, parsed: ParsedArgs = { positional: [], flags: {} }): Promise<void> {
  const web = hasFlag(parsed.flags, 'web');
  const json = hasFlag(parsed.flags, 'json');
  if (web && json) throw new Error('doctor --web 与 --json 不能同时使用');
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
  const adapters = Object.fromEntries(adapterKinds().map(kind => [kind, createAdapterSafe(kind)]));
  const report = {
    healthy: !issues.some(issue => issue.level === 'error'),
    workspace: root,
    host,
    flows: context.config.flows,
    docsRoot: context.docsRoot,
    features: { mode: context.config.features?.mode, dir: context.featuresDir },
    resources,
    adapters,
    issues,
  };
  if (json) { output(report); }
  else if (web || (process.stdin.isTTY && process.stdout.isTTY && await askDoctorWorkbench())) {
    const { startDoctorWorkbench } = await import('../../project/workbench/server.js');
    const workbench = await startDoctorWorkbench(report, true);
    output(`Doctor 工作台已启动：${workbench.url}\n按 Ctrl+C 结束服务。`);
    await new Promise<void>(resolve => {
      const stop = (): void => { process.off('SIGINT', stop); process.off('SIGTERM', stop); void workbench.close().finally(resolve); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
  } else output(report);
  if (issues.some(issue => issue.level === 'error')) process.exitCode = 1;
}

async function askDoctorWorkbench(): Promise<boolean> {
  const { createInterface } = await import('node:readline/promises');
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = (await terminal.question('检查完成。是否打开本机 Doctor 可视化工作台？[Y/n] ')).trim().toLowerCase();
    return answer === '' || answer === 'y' || answer === 'yes';
  } finally { terminal.close(); }
}

export function createAdapterSafe(kind: string): PlainObject {
  try { const adapter = createAdapter(kind); return { kind, capabilities: adapter.capabilities }; }
  catch (error: any) { return { kind, capabilities: null, error: error.message }; }
}

