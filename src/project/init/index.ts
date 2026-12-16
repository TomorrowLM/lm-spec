import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { packageRoot, projectPath, readLayered, readYaml, validName, loadFlow, type FeatureMode, type PlainObject } from '../config/index.js';
import { LEGACY_PROJECT_SETTINGS_PATH, PROJECT_SETTINGS_PATH, mergeProjectSettings } from '../config/project-settings.js';
import { refreshCache } from '../config/cache.js';
import { isBuiltinTemplate, validTemplateId, resolveTemplate } from '../../documents/templates/index.js';
import { copySkillFiles, listSharedSkills, sharedSkillsRoot } from '../../resources/skills/index.js';
import { probeResources } from '../../resources/probe.js';
import { type ResourceProbe } from '../../resources/types.js';
import { previewUserResources } from '../config/user-resources.js';
import { loadCatalog, mcpGuidance, skillGuidance, type ResourceCatalog } from '../../resources/catalog/index.js';
import { collectFlowResources } from '../sync/index.js';
import { validProfileId } from '../../resources/agents/index.js';

/** AGENTS.md 只保留两种实验期选项：注入受管指引，或完全不改动。 */
export type AgentsMdChoice = 'inject' | 'skip';
/** 文档模板落地方式：copy 复制到项目模板目录，skip 表示只用包内内置版本。 */
export type TemplatesChoice = 'copy' | 'skip';
/**
 * 缺失技能的处理方式。
 * 两处都查不到的技能一律从流程声明剔除，这里只决定补装时的目标位置：
 * project 装到项目 .agents/skills，shared 装到用户级公共目录，skip 表示不补装。
 * 实际获取与写入由 lm-spec skill install 完成。
 */
export type SkillInstallChoice = 'project' | 'shared' | 'skip';

export interface InitSelection {
  flows: string[];
  defaultFlow: string;
  /** 本机选择的 Agent，写入 user.yaml 而不是团队配置。 */
  agents?: string[];
  skills: string[];
  mcps: string[];
  featuresMode: FeatureMode;
  docsRoot: string;
  agentsMd: AgentsMdChoice;
  /** page 模式下的页面源码根目录；省略时使用默认值并在 warnings 中提示确认。 */
  pageSourceRoot?: string;
  /** 内置文档模板的处理方式：copy 落到项目模板目录供定制，skip 表示始终使用包内版本。 */
  templates: TemplatesChoice;
  /** 缺失技能安装到项目还是沿用公共目录。 */
  skillInstall: SkillInstallChoice;
  /** 向导明确选择的资源；缺省时保留既有自动汇总流程依赖的语义。 */
  selectedResources?: { skills: string[]; mcps: string[] };
  /** MCP 接入模式：local（默认）逐个写宿主配置；gateway 宿主只配一条 lm-spec 聚合网关。 */
  mcpMode?: 'gateway' | 'local';
  /** MCP 写入目标与接入方式属于本机偏好，写入 user.yaml，不进入团队配置。 */
  mcpTargets?: { agent: string; scope: 'project' | 'shared'; profile?: string }[];
}

/** CLI 可以直接将命令行取值传入，字段合法性由 previewInit 统一校验。 */
export interface InitSelectionInput {
  flows: string[];
  defaultFlow: string;
  agents?: string[];
  skills?: string[];
  mcps?: string[];
  featuresMode?: string;
  docsRoot?: string;
  agentsMd?: string;
  pageSourceRoot?: string;
  templates?: string;
  skillInstall?: string;
  selectedResources?: { skills: string[]; mcps: string[] };
  mcpMode?: string;
  mcpTargets?: { agent: string; scope: 'project' | 'shared'; profile?: string }[];
}

export interface InitFile {
  /** 相对项目根目录的路径，使用正斜杠。 */
  path: string;
  content: string;
  /** overwrite：init 直接重写已存在的受管文件（config.yaml、project.yaml / 旧格式 user.yaml）。 */
  action: 'create' | 'skip-existing' | 'merge' | 'overwrite';
  /** merge/overwrite 校验预览时读到的原文，防止应用前被他人改动。 */
  baseline?: string | null;
}

export interface InitPreview {
  files: InitFile[];
  /** 需要建立的缺失目录（相对项目根目录，正斜杠）。 */
  directories: string[];
  /** 因已存在而不写入的路径或本次未应用的冲突选择。 */
  skipped: string[];
  warnings: string[];
  hash: string;
  /** 供 CLI 报告结果，不参与写入。 */
  selection: InitSelection;
  flowResources: Record<string, { nodes: Record<string, { skills: string[]; mcp: (string | PlainObject)[]; resourceInstructions?: { resource: string; instructions: string }[] }> }>;
  /** 资源存在性探测结果，供用户确认哪些可用、哪些缺失。 */
  resources: ResourceProbe;
  /** 保留的兼容字段；当前不因本机资源缺失改写流程声明。 */
  removed: { flow: string; node: string; kind: 'skill' | 'mcp'; name: string; reason: string }[];
  /** 需要用户决定或补齐的动作说明。 */
  actions: string[];
  /** 注入方案选中的公共技能；apply 时写入公共目录。 */
  sharedSkill?: { name: string; targetDir: string; files: { path: string; content: string }[] } | null;
}

/** previewInit 的返回值在 CLI 层传递后的可接受形状；字段完整性由 applyInit 运行时校验。 */
export interface InitPreviewInput {
  files: { path: string; content: string; action: string; baseline?: string | null }[];
  directories?: string[];
  skipped?: string[];
  warnings?: string[];
  hash?: string;
  sharedSkill?: { name: string; targetDir: string; files: { path: string; content: string }[] } | null;
}

export interface InitApplyResult {
  created: string[];
  /** init 直接重写的受管文件（config.yaml、project.yaml、旧格式 user.yaml）。 */
  overwritten: string[];
  directories: string[];
  skipped: string[];
}

import { DEFAULTS } from './defaults.js';
import { configDocument, projectDocument, userDocument } from './config-document.js';

import { isRecord, assertSelection } from './selection.js';

import { injectAgentsMdSection } from './agents-md.js';
export { agentsMdTemplate, AGENTS_MD_BEGIN, AGENTS_MD_END, AGENTS_MD_LEGACY_BEGIN } from './agents-md.js';

/** 公共 lm-spec 技能随包分发在 assets/skills/lm-spec/，文案不再硬编码在源码里。 */
function builtinSkillFilePath(name: string): string {
  return path.join(packageRoot, 'assets', 'skills', 'lm-spec', name);
}

/**
 * 返回项目无关的公共技能；项目配置只在执行时从当前项目缓存读取。
 * 保留参数以兼容现有调用方，模板缺失时返回 null。
 */
export async function renderLmSpecSkillContent(
  selection: Pick<InitSelection, 'flows' | 'defaultFlow' | 'docsRoot' | 'featuresMode'>,
  available: { skills: string[]; mcps: string[] },
): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(builtinSkillFilePath('SKILL.md'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return null;
  }
  void selection; void available;
  return raw;
}

import { exists, previewHash } from './preview-utils.js';
export { applyInit } from './apply.js';

interface ExistingState {
  /** 本次 init 后的生效目录与项目变量；config 被覆盖，个人层保留项参与合并。 */
  docsRoot: string;
  featuresDir: string;
  designsDir: string;
  templatesDir: string;
  variables: PlainObject;
  /** 项目 project.yaml 中的团队变量；旧 config.variables 用于迁移。 */
  projectVariables: PlainObject;
  /** project.yaml 的完整团队配置；旧 config 中的 output/templates 会迁移到这里。 */
  projectSettings: PlainObject;
  conflicts: string[];
  /** 已有 user.yaml 的判定结果与保留内容。 */
  userLayer: { action: 'create' | 'skip-existing' | 'overwrite'; kept: PlainObject; note: string | null };
  /** config.yaml 存在但无法解析，本次保留原文件不覆盖。 */
  configUnreadable?: boolean;
  projectSettingsUnreadable?: boolean;
}

/**
 * 读取已有个人覆盖层，决定 user.yaml 本次动作并给出说明。
 * - 不存在：create。
 * - 新分层格式（version 2、无 initialization / flowResources）：保留个人定制（skip-existing）。
 * - 旧版分层格式（version 2 且含 initialization 或 flowResources）：移除过期字段，保留其他个人设置，并刷新本机资源清单。
 * - 旧单层格式（含 initialization）：升级为分层文档（overwrite），保留可识别的个人偏好并更新本机资源清单。
 * - 无法解析：保留原文件不动，只记冲突，绝不覆盖。
 */
async function readUserLayer(root: string): Promise<{ action: 'create' | 'skip-existing' | 'overwrite'; kept: PlainObject; note: string | null }> {
  const userFile = await projectPath(root, '.spec/user.yaml');
  if (!(await exists(userFile))) return { action: 'create', kept: {}, note: null };
  let parsed: PlainObject;
  try {
    parsed = await readYaml(userFile);
  } catch (error) {
    return { action: 'skip-existing', kept: {}, note: `.spec/user.yaml 已存在但无法解析，本次初始化保留原文件，请人工确认：${(error as Error).message}` };
  }
  if (parsed.version === 2) {
    // 旧版 initialization 已迁移；flowResources 仍是有效的个人节点覆盖配置，必须保留。
    if (parsed.initialization !== undefined) {
      const kept = { ...parsed };
      delete kept.initialization;
      return { action: 'overwrite', kept, note: '.spec/user.yaml 中的旧 initialization 已迁移；个人配置与节点覆盖保留，本机可用资源清单由本次探测更新。' };
    }
    return { action: 'skip-existing', kept: parsed, note: null };
  }
  // 旧单层格式：升级为新的个人层；机器本机资源清单由本次探测生成。
  return {
    action: 'overwrite',
    kept: {},
    note: '.spec/user.yaml 为旧格式，本次已升级为新版个人配置，并写入本机已探测可用的资源清单。',
  };
}

/**
 * 读取已有配置，算出本次 init 后的生效目录与个人覆盖层动作。
 * - config.yaml 是 init 生成的默认配置：本次选择会直接覆盖它，因此生效值取本次选择。
 * - user.yaml 保留个人定制：新分层格式保留并参与生效合并；旧单层格式升级为新的个人层。
 * - 无法解析的文件保留不动，只记冲突说明。
 */
async function readExistingState(root: string, selection: InitSelection): Promise<ExistingState> {
  const state: ExistingState = {
    docsRoot: selection.docsRoot,
    featuresDir: DEFAULTS.featuresDir,
    designsDir: DEFAULTS.designsDir,
    templatesDir: DEFAULTS.templatesDir,
    variables: {},
    projectVariables: {},
    projectSettings: {},
    conflicts: [],
    userLayer: { action: 'create', kept: {}, note: null },
  };
  const configFile = await projectPath(root, '.spec/config.yaml');
  const projectSettingsFile = await projectPath(root, PROJECT_SETTINGS_PATH);
  const legacyProjectSettingsFile = await projectPath(root, LEGACY_PROJECT_SETTINGS_PATH);
  // 生效目录 = 本次选择（config 将被覆盖）被保留的个人层覆盖后的结果。
  const userLayer = await readUserLayer(root);
  state.userLayer = userLayer;
  if (userLayer.note) state.conflicts.push(userLayer.note);
  const keptFeatures = isRecord(userLayer.kept.features) ? userLayer.kept.features : {};
  const keptOutput = isRecord(userLayer.kept.output) ? userLayer.kept.output : {};
  const keptOutputFeatures = isRecord(keptOutput.features) ? keptOutput.features : {};
  // 兼容旧键 output.changes（已更名 output.design）。
  const keptOutputDesign = isRecord(keptOutput.design) ? keptOutput.design : isRecord(keptOutput.changes) ? keptOutput.changes : {};
  const keptTemplates = isRecord(userLayer.kept.templates) ? userLayer.kept.templates : {};
  if (typeof keptFeatures.dir === 'string' && keptFeatures.dir) state.featuresDir = keptFeatures.dir;
  if (typeof keptOutputDesign.dir === 'string' && keptOutputDesign.dir) state.designsDir = keptOutputDesign.dir;
  if (typeof keptTemplates.dir === 'string' && keptTemplates.dir) state.templatesDir = keptTemplates.dir;
  if (typeof keptOutput.root === 'string' && keptOutput.root) state.docsRoot = keptOutput.root;
  const keptVariables = isRecord(userLayer.kept.variables) ? userLayer.kept.variables : {};

  // project.yaml 是项目级输出与路径配置。旧 config.yaml 中的对应字段只用于首次迁移。
  let legacyConfig: PlainObject = {};
  if (await exists(configFile)) {
    try {
      const existingConfig = await readYaml(configFile);
      legacyConfig = {
        ...(isRecord(existingConfig.variables) ? { variables: existingConfig.variables } : {}),
        ...(isRecord(existingConfig.output) ? { output: existingConfig.output } : {}),
        ...(isRecord(existingConfig.templates) ? { templates: existingConfig.templates } : {}),
      };
    } catch (error) {
      state.conflicts.push(`.spec/config.yaml 已存在但无法解析，本次初始化保留原文件，请人工确认：${(error as Error).message}`);
      state.configUnreadable = true;
    }
  }
  let projectSettingsContent: PlainObject = {};
  const settingsFile = await exists(projectSettingsFile) ? projectSettingsFile : legacyProjectSettingsFile;
  if (await exists(settingsFile)) {
    try {
      projectSettingsContent = await readYaml(settingsFile);
    } catch (error) {
      const relative = settingsFile === projectSettingsFile ? PROJECT_SETTINGS_PATH : LEGACY_PROJECT_SETTINGS_PATH;
      state.conflicts.push(`${relative} 已存在但无法解析，本次初始化保留原文件，请人工确认：${(error as Error).message}`);
      state.projectSettingsUnreadable = true;
    }
  }
  const projectSettings = mergeProjectSettings(legacyConfig, projectSettingsContent);
  state.projectSettings = projectSettings;
  state.projectVariables = isRecord(projectSettings.variables) ? projectSettings.variables : {};
  // 旧 user.variables 仍作为迁移兼容；新初始化不再把本机配置写入 user.variables。
  state.variables = { ...state.projectVariables, ...keptVariables };
  if (typeof keptFeatures.mode === 'string' && keptFeatures.mode !== selection.featuresMode) {
    state.conflicts.push(`个人层 user.yaml 的 features.mode 保持 ${JSON.stringify(keptFeatures.mode)}，本次选择 ${JSON.stringify(selection.featuresMode)} 只写入 config.yaml 团队默认，生效值仍以个人层为准`);
  }
  return state;
}

/** 收集所选流程声明的 requiredTemplates、节点 outputs 模板与返工模板。 */
async function selectedFlowTemplateIds(root: string, flows: string[], projectVars: PlainObject): Promise<string[]> {
  const names = new Set<string>();
  for (const flowName of flows) {
    const reworkTemplate = `${flowName}/rework`;
    if (isBuiltinTemplate(reworkTemplate)) names.add(reworkTemplate);
    const flow = await loadFlow(root, flowName, projectVars);
    if (flow.requiredTemplates !== undefined) {
      if (!Array.isArray(flow.requiredTemplates)) throw new Error(`流程 ${flowName} 的 requiredTemplates 必须是模板 ID 列表`);
      for (const template of flow.requiredTemplates) {
        validTemplateId(template, `流程 ${flowName} 的 requiredTemplates`);
        names.add(template);
      }
    }
    for (const node of flow.nodes) {
      if (node.outputs === undefined) continue;
      if (!Array.isArray(node.outputs)) throw new Error(`流程 ${flowName} 节点 ${node.id} 的 outputs 必须是列表`);
      for (const output of node.outputs) {
        if (!isRecord(output)) throw new Error(`流程 ${flowName} 节点 ${node.id} 的 outputs 每项必须是对象`);
        if (output.template === undefined) continue;
        validTemplateId(output.template, `流程 ${flowName} 节点 ${node.id} 的 outputs.template`);
        names.add(output.template);
      }
    }
  }
  return [...names];
}

/**
 * 生成初始化预览：只读项目与内置资源，不写任何文件。
 * 已存在的文件一律标记 skip-existing，applyInit 不会覆盖或追加修改。
 */
export async function previewInit(root: string, selection: InitSelection | InitSelectionInput): Promise<InitPreview> {
  const chosen = assertSelection(selection);
  const files: InitFile[] = [];
  const directories: string[] = [];
  const skipped: string[] = [];
  const warnings: string[] = [];
  const existing = await readExistingState(root, chosen);

  // 将用户选中的内置流程作为项目副本落到 .spec/flows，供团队按项目定制。
  // 已存在的同名流程是项目覆盖文件，始终保留，不用包内版本覆盖。
  for (const flowName of chosen.flows) {
    const target = `.spec/flows/${flowName}.yaml`;
    if (await exists(await projectPath(root, target))) {
      skipped.push(target);
      continue;
    }
    const source = path.join(packageRoot, 'assets', 'flows', `${flowName}.yaml`);
    try {
      files.push({ path: target, content: await readFile(source, 'utf8'), action: 'create' });
    } catch (error) {
      throw new Error(`无法复制所选流程 ${flowName} 到 ${target}：${(error as Error).message}`, { cause: error });
    }
  }

  // 先按流程声明与用户选择汇总需要检查的资源，再逐项探测真实存在性。
  const declaredScan = await collectFlowResources(root, chosen.flows, existing.variables);
  const declaredSkills = new Set<string>(chosen.skills);
  const declaredMcps = new Set<string>(chosen.mcps);
  for (const [flow, entry] of Object.entries(declaredScan.flowResources)) {
    // 已有项目流程不覆盖，其实际依赖仍需探测和记录，即使用户本次没有选择。
    const hasProjectFlow = await exists(await projectPath(root, `.spec/flows/${flow}.yaml`));
    for (const node of Object.values(entry.nodes)) {
      for (const skill of node.skills) {
        if (!chosen.selectedResources || chosen.selectedResources.skills.includes(skill) || hasProjectFlow) declaredSkills.add(skill);
      }
      for (const mcp of node.mcp) {
        const name = typeof mcp === 'string' ? mcp : mcp.server;
        if (!chosen.selectedResources || chosen.selectedResources.mcps.includes(name) || hasProjectFlow) declaredMcps.add(name);
      }
    }
  }
  // gateway 模式下清单可代理的 MCP 视为可接入（宿主只需一条 lm-spec 服务）；local 模式按宿主配置逐个探测。
  const resources = await probeResources(root, [...declaredSkills], [...declaredMcps], { mcpMode: chosen.mcpMode ?? 'local' });
  const missingSkills = new Set(resources.skills.filter((item) => item.missing).map((item) => item.name));
  const missingMcps = new Set(resources.mcps.filter((item) => item.missing).map((item) => item.name));
  const actions: string[] = [];
  const removed: InitPreview['removed'] = [];

  // 资源清单给出名字到来源的映射；缺失时按清单告知去哪取，清单不可用时退回通用提示。
  let catalog: ResourceCatalog | null = null;
  try {
    catalog = await loadCatalog(root);
  } catch (error) {
    warnings.push(`资源清单不可用，缺失资源只能给出通用指引：${(error as Error).message}`);
  }

  // 缺失资源保留在团队流程声明中，但不会写入个人可用资源清单；缓存生成时会过滤它们。
  for (const name of missingSkills) {
    if (chosen.skillInstall === 'skip') {
      actions.push(`技能 ${name} 本次不安装（--skill-install skip），不会写入个人可用资源清单`);
      continue;
    }
    const target = chosen.skillInstall === 'shared' ? `公共 ${sharedSkillsRoot()}` : '项目 .agents/skills';
    const origin = catalog ? skillGuidance(catalog, name) : '来源未知';
    actions.push(`技能 ${name} 缺失：项目 .agents/skills 与公共 ${sharedSkillsRoot()} 都没有，不会写入个人可用资源清单。${origin}；安装到${target}后执行 lm-spec setup`);
  }
  for (const name of missingMcps) {
    const guidance = catalog
      ? `${mcpGuidance(catalog, name)}；配置完成后执行 lm-spec setup`
      : `MCP ${name} 请在宿主配置（如 ~/.codex/config.toml 的 [mcp_servers.${name}]，或 VS Code mcp.json 的 servers.${name}）中配置后执行 lm-spec setup`;
    actions.push(`MCP ${name} 缺失：宿主配置中没有该服务，不会写入个人可用资源清单。${guidance}`);
  }

  // 流程 YAML 保留团队节点定义；本机资源状态单独写入 user.yaml，由缓存生成时过滤。
  const flowResources = declaredScan.flowResources;
  // 团队层保留项目选中的资源；个人层记录这台机器实际可用的资源。
  const available = {
    skills: [...declaredSkills].filter((name) => !missingSkills.has(name)),
    mcps: [...declaredMcps].filter((name) => !missingMcps.has(name)),
  };
  for (const item of declaredScan.warnings) {
    if (item.includes('没有声明技能或 MCP')) continue;
    warnings.push(item);
  }
  if (chosen.featuresMode === 'page' && chosen.pageSourceRoot === undefined) warnings.push(`未指定 pageSourceRoot，按默认值 ${DEFAULTS.pageSourceRoot} 写入 output.features.pageSourceRoot，请按项目实际页面目录确认`);

  const resourcesForConfig: PlainObject = {
    skills: [...declaredSkills],
    mcps: [...declaredMcps],
  };

  // config.yaml 只保存团队流程与资源需求；project.yaml 保存项目共享输出位置，user.yaml 保存本机选择。
  const configContent = stringify(configDocument(chosen, {}, resourcesForConfig, flowResources), { lineWidth: 0, indent: 2 });
  const configAbsolute = await projectPath(root, '.spec/config.yaml');
  if (existing.configUnreadable) {
    files.push({ path: '.spec/config.yaml', content: configContent, action: 'skip-existing' });
    skipped.push('.spec/config.yaml');
  } else if (await exists(configAbsolute)) {
    files.push({ path: '.spec/config.yaml', content: configContent, action: 'overwrite', baseline: await readFile(configAbsolute, 'utf8') });
  } else {
    files.push({ path: '.spec/config.yaml', content: configContent, action: 'create' });
  }

  const bundledProjectSettings = await readYaml(path.join(packageRoot, 'assets', 'project.yaml'));
  const projectContent = stringify(projectDocument(chosen, existing.projectSettings, bundledProjectSettings), { lineWidth: 0, indent: 2 });
  const projectAbsolute = await projectPath(root, PROJECT_SETTINGS_PATH);
  if (existing.projectSettingsUnreadable) {
    files.push({ path: PROJECT_SETTINGS_PATH, content: projectContent, action: 'skip-existing' });
    skipped.push(PROJECT_SETTINGS_PATH);
  } else if (await exists(projectAbsolute)) {
    files.push({ path: PROJECT_SETTINGS_PATH, content: projectContent, action: 'overwrite', baseline: await readFile(projectAbsolute, 'utf8') });
  } else {
    files.push({ path: PROJECT_SETTINGS_PATH, content: projectContent, action: 'create' });
  }

  // user.yaml 保存本机 Agent、MCP 目标、技能安装位置和实际可用资源。
  const userLayer = existing.userLayer;
  const userPreferences = {
    agents: chosen.agents,
    skillInstall: chosen.skillInstall === 'skip' ? 'shared' as const : chosen.skillInstall,
    mcpMode: chosen.mcpMode ?? 'local',
    ...(chosen.mcpTargets?.length ? { mcpTargets: chosen.mcpTargets } : {}),
  };
  let userContent = userDocument(available, undefined, userPreferences);
  if (userLayer.action === 'skip-existing') {
    try {
      const resourcePreview = await previewUserResources(root, available, userPreferences);
      userContent = resourcePreview.content;
      const baseline = resourcePreview.baseline;
      if (baseline !== userContent) files.push({ path: '.spec/user.yaml', content: userContent, action: 'overwrite', baseline: baseline ?? undefined });
      else skipped.push('.spec/user.yaml');
    } catch (error) {
      files.push({ path: '.spec/user.yaml', content: userDocument(), action: 'skip-existing' });
      skipped.push('.spec/user.yaml');
      warnings.push(`无法同步个人资源清单，保留现有 user.yaml：${(error as Error).message}`);
    }
  } else if (userLayer.action === 'overwrite') {
    files.push({ path: '.spec/user.yaml', content: userDocument(available, userLayer.kept, userPreferences), action: 'overwrite', baseline: await readFile(await projectPath(root, '.spec/user.yaml'), 'utf8') });
  } else {
    files.push({ path: '.spec/user.yaml', content: userContent, action: 'create' });
  }

  // 个人覆盖层与合并缓存不进 Git：把 .spec/user.yaml 与 .spec/.cache/ 追加到项目 .gitignore（已有则不重复，保留原内容与注释）。
  const gitignoreFile = await projectPath(root, '.gitignore');
  const gitignoreExists = await exists(gitignoreFile);
  const gitignoreOriginal = gitignoreExists ? await readFile(gitignoreFile, 'utf8') : null;
  const ignoreEntries = ['.spec/user.yaml', '.spec/.cache/'];
  const existingLines = gitignoreOriginal === null ? [] : gitignoreOriginal.split(/\r?\n/).map(line => line.trim());
  const missingEntries = ignoreEntries.filter(entry => !existingLines.includes(entry));
  if (missingEntries.length) {
    const block = `# lm-spec 个人配置层与合并缓存，不提交\n${missingEntries.join('\n')}\n`;
    const merged = gitignoreOriginal === null ? block : `${gitignoreOriginal.replace(/\s*$/, '')}\n\n${block}`;
    files.push({ path: '.gitignore', content: merged, action: gitignoreExists ? 'merge' : 'create', ...(gitignoreExists ? { baseline: gitignoreOriginal } : {}) });
  } else {
    skipped.push('.gitignore');
  }
  warnings.push(...existing.conflicts);

  const agentsFile = await projectPath(root, 'AGENTS.md');
  const agentsExists = await exists(agentsFile);
  const originalAgents = agentsExists ? await readFile(agentsFile, 'utf8') : null;
  // AGENTS.md 本体：skip 保持不动；inject 交给下方标记段处理。
  if (chosen.agentsMd === 'skip') {
    if (agentsExists) skipped.push('AGENTS.md');
    else warnings.push('已选择跳过 AGENTS.md，项目指令需由宿主或人工准备');
  }

  // 公共技能 lm-spec 是包内维护的项目无关资源；普通技能安装仍不覆盖。
  let sharedSkill: InitPreview['sharedSkill'] = null;
  const targetDir = path.join(sharedSkillsRoot(), 'lm-spec');
  const skillContent = await renderLmSpecSkillContent(chosen, available);
  if (skillContent === null) {
    warnings.push('包内公共技能模板 assets/skills/lm-spec/SKILL.md 缺失，本次未安装公共技能，请确认 lm-spec 安装完整');
  } else {
    sharedSkill = { name: 'lm-spec', targetDir, files: [{ path: 'SKILL.md', content: skillContent }] };
  }

  // 标记段注入只在 agentsMd === 'inject' 时进行：不存在则创建，已存在则合并（带原文校验）。
  if (chosen.agentsMd === 'inject') {
    const injected = injectAgentsMdSection(originalAgents);
    if (injected !== originalAgents) files.push({ path: 'AGENTS.md', content: injected, action: agentsExists ? 'merge' : 'create', ...(agentsExists ? { baseline: originalAgents } : {}) });
    else skipped.push('AGENTS.md 注入');
  }

  if (chosen.templates === 'copy') {
    // 模板只按所选流程引用落地；相同用途的不同流程模板保持独立。
    const templateNames = new Set([
      ...await selectedFlowTemplateIds(root, chosen.flows, existing.variables),
    ]);
    for (const name of templateNames) {
      const target = `${existing.templatesDir}/${name}.md`;
      if (await exists(await projectPath(root, target))) { skipped.push(target); continue; }
      try {
        const resolved = await resolveTemplate(root, existing.templatesDir, name);
        if (!resolved) {
          warnings.push(`流程模板引用 ${name}，但项目和 lm-spec 包内都没有对应模板`);
          continue;
        }
        files.push({ path: target, content: resolved.content, action: 'create' });
        const segments = name.split('/');
        for (let index = 1; index < segments.length; index++) {
          const directory = `${existing.templatesDir}/${segments.slice(0, index).join('/')}`;
          if (!(await exists(await projectPath(root, directory))) && !directories.includes(directory)) directories.push(directory);
        }
      } catch (error) {
        warnings.push(`无法复制文档模板 ${name}：${(error as Error).message}`);
      }
    }
  } else {
    warnings.push('本次未复制文档模板；已有项目模板照常使用，缺少时回退到 lm-spec 包内版本；需要复制模板供定制时执行 lm-spec init --templates copy');
  }
  if (available.mcps.length) warnings.push(`MCP ${available.mcps.join('、')} 已在宿主配置中命中，lm-spec 只登记名称，不安装服务也不修改宿主配置`);

  for (const candidate of [
    existing.docsRoot,
    `${existing.docsRoot}/${existing.featuresDir}`,
    `${existing.docsRoot}/${existing.designsDir}`,
    '.spec',
    '.spec/flows',
    existing.templatesDir,
  ]) {
    if (await exists(await projectPath(root, candidate))) continue;
    if (!directories.includes(candidate)) directories.push(candidate);
  }

  const preview: InitPreview = { files, directories, skipped, warnings, hash: '', selection: chosen, flowResources, resources, removed, actions, sharedSkill };
  preview.hash = previewHash(preview);
  return preview;
}

