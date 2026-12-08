import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { packageRoot, projectPath, readYaml, validName, type FeatureMode, type PlainObject } from '../config/index.js';
import { BUILTIN_TEMPLATE_NAMES, builtinTemplatePath } from '../templates/index.js';
import { copySkillFiles, listSharedSkills, probeResources, sharedSkillsRoot, type ResourceProbe } from '../resources/index.js';
import { loadCatalog, mcpGuidance, skillGuidance, type ResourceCatalog } from '../resources/catalog.js';
import { pruneFlowResources, type PrunedDeclaration } from '../resources/prune.js';
import { collectFlowResources, collectFlowResourcesFromContent } from '../sync/index.js';
import { validProfileId } from '../resources/agents.js';

export type AgentsMdChoice = 'use-existing' | 'create' | 'skip' | 'inject';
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
  copilotProfile?: string;
}

/** CLI 可以直接将命令行取值传入，字段合法性由 previewInit 统一校验。 */
export interface InitSelectionInput {
  flows: string[];
  defaultFlow: string;
  skills?: string[];
  mcps?: string[];
  featuresMode?: string;
  docsRoot?: string;
  agentsMd?: string;
  pageSourceRoot?: string;
  templates?: string;
  skillInstall?: string;
  selectedResources?: { skills: string[]; mcps: string[] };
  copilotProfile?: string;
}

export interface InitFile {
  /** 相对项目根目录的路径，使用正斜杠。 */
  path: string;
  content: string;
  action: 'create' | 'skip-existing' | 'merge';
  /** merge 动作校验预览时读到的原文，防止应用前被他人改动。 */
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
  flowResources: Record<string, { nodes: Record<string, { skills: string[]; mcp: string[] }> }>;
  /** 资源存在性探测结果，供用户确认哪些可用、哪些缺失。 */
  resources: ResourceProbe;
  /** 因缺失而被剔除的流程声明，避免不可用资源进入项目 YAML。 */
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
  directories: string[];
  skipped: string[];
}

const DEFAULTS = {
  docsRoot: 'docs',
  featuresDir: 'features',
  changesDir: 'design',
  overview: 'README.md',
  page: '{pagePath}/index.md',
  module: '{module}/README.md',
  feature: '{module}/{feature}.md',
  pageSourceRoot: 'src/pages',
  templatesDir: '.spec/templates',
};

function isRecord(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function object(value: unknown, label: string): PlainObject {
  if (!isRecord(value)) throw new Error(`${label}必须是对象`);
  return value;
}

/** 校验用户给出的项目内相对路径形状；越界检查统一交给 projectPath。 */
function safeRelative(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}必须是非空字符串`);
  const text = value.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (text.includes('\0') || path.isAbsolute(text) || text.startsWith('/')) throw new Error(`${label}不能使用绝对路径：${value}`);
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') throw new Error(`${label}包含空的路径片段：${value}`);
    if (segment === '..') throw new Error(`${label}不能使用 ..：${value}`);
  }
  return text;
}

function nameList(value: unknown, label: string): string[] {
  if (!Array.isArray(value)) throw new Error(`${label}必须是名称列表`);
  const names: string[] = [];
  for (const item of value) { validName(item, label); if (!names.includes(item)) names.push(item); }
  return names;
}

function assertSelection(selection: unknown): InitSelection {
  const input = object(selection, '初始化选择');
  if (!Array.isArray(input.flows) || !input.flows.length) throw new Error('flows 必须是非空的流程名称列表');
  const flows = nameList(input.flows, 'flows 中的流程名称');
  validName(input.defaultFlow, '默认流程');
  if (!flows.includes(input.defaultFlow)) throw new Error(`默认流程 ${input.defaultFlow} 必须包含在 flows 中`);
  if (input.featuresMode !== 'page' && input.featuresMode !== 'module') throw new Error('featuresMode 只能是 page 或 module');
  const agentsMd = input.agentsMd as AgentsMdChoice;
  if (!['use-existing', 'create', 'skip', 'inject'].includes(agentsMd)) throw new Error("agentsMd 只能是 'use-existing'、'create'、'skip' 或 'inject'");
  const templates = (input.templates ?? 'copy') as TemplatesChoice;
  if (!['copy', 'skip'].includes(templates)) throw new Error("templates 只能是 'copy' 或 'skip'");
  const skillInstall = (input.skillInstall ?? 'project') as SkillInstallChoice;
  if (!['project', 'shared', 'skip'].includes(skillInstall)) throw new Error("skillInstall 只能是 'project'、'shared' 或 'skip'");
  const docsRoot = input.docsRoot === undefined ? DEFAULTS.docsRoot : safeRelative(input.docsRoot, 'docsRoot');
  const pageSourceRoot = input.pageSourceRoot === undefined ? undefined : safeRelative(input.pageSourceRoot, 'pageSourceRoot');
  if (pageSourceRoot !== undefined && input.featuresMode !== 'page') throw new Error('pageSourceRoot 仅在 featuresMode 为 page 时使用');
  const selected = input.selectedResources === undefined ? undefined : object(input.selectedResources, 'selectedResources');
  if (input.copilotProfile !== undefined && input.copilotProfile !== 'default') validProfileId(input.copilotProfile);
  const selectedResources = selected ? {
    skills: nameList(selected.skills, 'selectedResources.skills'),
    mcps: nameList(selected.mcps, 'selectedResources.mcps'),
  } : undefined;
  return {
    flows,
    defaultFlow: input.defaultFlow,
    skills: selectedResources?.skills ?? nameList(input.skills ?? [], 'skills 中的技能名称'),
    mcps: selectedResources?.mcps ?? nameList(input.mcps ?? [], 'mcps 中的 MCP 名称'),
    featuresMode: input.featuresMode as FeatureMode,
    docsRoot,
    agentsMd,
    templates,
    skillInstall,
    ...(selectedResources ? { selectedResources } : {}),
    ...(input.copilotProfile !== undefined ? { copilotProfile: input.copilotProfile as string } : {}),
    ...(pageSourceRoot !== undefined ? { pageSourceRoot } : {}),
  };
}

function configDocument(selection: InitSelection): PlainObject {
  const pageSourceRoot = selection.pageSourceRoot ?? (selection.featuresMode === 'page' ? DEFAULTS.pageSourceRoot : DEFAULTS.pageSourceRoot);
  return {
    version: 1,
    flows: { enabled: selection.flows, default: selection.defaultFlow },
    output: {
      root: selection.docsRoot,
      features: {
        dir: DEFAULTS.featuresDir,
        overview: DEFAULTS.overview,
        pageSourceRoot,
        page: DEFAULTS.page,
        module: DEFAULTS.module,
        feature: DEFAULTS.feature,
      },
      changes: {
        dir: DEFAULTS.changesDir,
        folder: '{date}-{slug}-design',
        entry: 'index.md',
        specDir: 'spec',
        ledger: 'tasks.json',
        results: 'results/{taskId}.md',
        reworks: 'reworks/{taskId}-rework-{attempt}.md',
        evidence: 'evidence/{nodeId}.md',
      },
    },
    templates: { dir: DEFAULTS.templatesDir },
    agents: { default: 'copilot', copilot: { command: 'code' }, dsh: { mode: 'headless', profile: 'headless' } },
  };
}

function userDocument(selection: InitSelection, flowResources: InitPreview['flowResources'], available: { skills: string[]; mcps: string[] }): PlainObject {
  return {
    initialization: {
      template: selection.defaultFlow,
      agentsMd: selection.agentsMd,
      templates: selection.templates,
      skillInstall: selection.skillInstall,
      docsRoot: selection.docsRoot,
      flows: selection.flows,
      skills: available.skills,
      mcps: available.mcps,
      ...(selection.copilotProfile ? { copilotProfile: selection.copilotProfile } : {}),
    },
    features: { mode: selection.featuresMode },
    flowResources,
  };
}

export function agentsMdTemplate(): string {
  return [
    '# 项目研发约定',
    '',
    '本文件由 lm-spec 初始化生成，请按项目实际情况补充，后续初始化不会覆盖修改。',
    '',
    '- 需求、方案、任务与验收记录位于配置指定的文档目录，流程由 `.spec/config.yaml` 选择。',
    '- 修改代码前先确认范围与验收标准；无法确认的关键问题交用户决定，不做无依据猜测。',
    '- 执行 lm-spec 流程节点时按节点声明使用技能与 MCP，缺失资料时如实标注为未验证。',
    '',
  ].join('\n');
}

export const AGENTS_MD_BEGIN = '<!-- lm-spec:begin · written by lm-spec init -->';
export const AGENTS_MD_END = '<!-- lm-spec:end -->';
/** 旧版只写了 begin 标记；识别为不完整，避免误当作普通文本再追加一整套管理段。 */
export const AGENTS_MD_LEGACY_BEGIN = '<!-- lm-spec:begin -->';

/** 公共 lm-spec 技能：init 注入方案时安装，已有文件不覆盖。 */
const LMSPEC_SKILL_FILES: Record<string, string> = {
  'SKILL.md': [
    '---',
    'name: lm-spec',
    'description: 使用 lm-spec 流程完成需求、方案、任务、验收与返工；先读项目 .spec 配置，再按流程节点执行。',
    '---',
    '',
    '# lm-spec 流程技能',
    '',
    '## 使用步骤',
    '',
    '1. 读取项目 `.spec/config.yaml` 与 `.spec/user.yaml`，确认启用流程、默认流程与资源声明。',
    '2. 需求开发先建 change：`lm-spec start <slug> --title "..." --flow <flow>`；已有 change 用 `lm-spec status` 查看状态。',
    '3. 按当前节点要求读取技能、MCP 与上游产物；缺失的必需资源按 blocked 回传，不编造资料。',
    '4. 派发或执行任务用 `lm-spec dispatch <taskId>`；完成后必须回写结构化结论：`lm-spec submit <taskId> --status succeeded|blocked|failed --summary "..."`。',
    '5. 结果文件必须存在且非空；节点声明 outputs 时逐项核对。',
    '6. 验收不通过用 `lm-spec review <taskId> --rework --note "..."`；返工按原任务迭代，文档中记录尝试历史。',
    '',
    '## 边界',
    '',
    '- 不改 `.spec` 配置和流程 YAML，除非需求明确要求；初始化不覆盖已有文件。',
    '- 需要用户确认的节点先确认再继续。',
    '- 无法确认的事实标注为未验证，不替换为猜测。',
    '',
  ].join('\n'),
};

/** 受管理段落：重复注入不重复追加；标记被手工改坏时拒绝，不猜原意。 */
function injectAgentsMdSection(original: string | null): string {
  const section = [
    AGENTS_MD_BEGIN,
    '以下内容由 lm-spec 初始化管理，请勿在标记内手工修改。',
    '',
    '- 需求、方案、任务与验收按 lm-spec 流程执行；先读取并遵循公共技能 lm-spec 的说明。',
    '- 缺少必要资源时如实标注为未验证或 blocked，不编造资料。',
    '',
    AGENTS_MD_END,
    '',
  ].join('\n');
  if (original === null || !original.trim()) return `${section}`;
  const begin = original.indexOf(AGENTS_MD_BEGIN);
  const end = original.indexOf(AGENTS_MD_END);
  if (original.includes(AGENTS_MD_BEGIN) || original.includes(AGENTS_MD_END)) {
    if (begin < 0 || end < 0 || end < begin) throw new Error('AGENTS.md 中的 lm-spec 标记不完整，请手工修复后再注入');
    const managed = original.slice(begin, end + AGENTS_MD_END.length).trim();
    const expected = `${AGENTS_MD_BEGIN}\n以下内容由 lm-spec 初始化管理，请勿在标记内手工修改。\n\n- 需求、方案、任务与验收按 lm-spec 流程执行；先读取并遵循公共技能 lm-spec 的说明。\n- 缺少必要资源时如实标注为未验证或 blocked，不编造资料。\n${AGENTS_MD_END}`.trim();
    if (managed !== expected) {
      // 标记仍配对但内容被人工调整时按幂等处理：段落所有权已明确，不覆盖用户补充内容。
      if (!managed.startsWith(AGENTS_MD_BEGIN) || !managed.endsWith(AGENTS_MD_END)) {
        throw new Error('AGENTS.md 中的 lm-spec 标记段落已被修改，请手工合并后再重新注入');
      }
    }
    return original;
  }
  if (original.includes(AGENTS_MD_LEGACY_BEGIN)) throw new Error('AGENTS.md 中的 lm-spec 标记不完整，请手工修复后再注入');
  return `${original.replace(/\s*$/, '')}\n\n${section}`;
}

async function exists(absolute: string): Promise<boolean> {
  try {
    await access(absolute);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    throw error;
  }
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function previewHash(preview: InitPreviewInput): string {
  return digest({ files: preview.files, directories: preview.directories ?? [], skipped: preview.skipped ?? [], warnings: preview.warnings ?? [], sharedSkill: preview.sharedSkill ?? null });
}

interface ExistingState {
  /** 已有配置决定的生效目录与项目变量；无配置时沿用本次选择。 */
  docsRoot: string;
  featuresDir: string;
  changesDir: string;
  templatesDir: string;
  variables: PlainObject;
  conflicts: string[];
}

/**
 * 读取已有同名配置：这些文件不会被写入或追加修改，
 * 这里只收集与本次选择冲突的说明，并按已有配置算出生效的文档目录，
 * 避免为未被应用的选择不必要地建立目录。
 */
async function readExistingState(root: string, selection: InitSelection): Promise<ExistingState> {
  const state: ExistingState = {
    docsRoot: selection.docsRoot,
    featuresDir: DEFAULTS.featuresDir,
    changesDir: DEFAULTS.changesDir,
    templatesDir: DEFAULTS.templatesDir,
    variables: {},
    conflicts: [],
  };
  const configFile = await projectPath(root, '.spec/config.yaml');
  if (!(await exists(configFile))) return state;
  let config: PlainObject;
  try {
    config = await readYaml(configFile);
  } catch (error) {
    state.conflicts.push(`.spec/config.yaml 已存在但无法解析，本次初始化保留原文件，请人工确认：${(error as Error).message}`);
    return state;
  }
  if (config.flows !== undefined) {
    const flows = object(config.flows, '.spec/config.yaml 的 flows');
    const enabled = Array.isArray(flows.enabled) ? flows.enabled.filter((name: unknown): name is string => typeof name === 'string') : [];
    if (enabled.join(',') !== selection.flows.join(',')) state.conflicts.push(`.spec/config.yaml 的 flows.enabled 保持 ${JSON.stringify(enabled)}，本次选择 ${JSON.stringify(selection.flows)} 未应用`);
    if (typeof flows.default === 'string' && flows.default !== selection.defaultFlow) state.conflicts.push(`.spec/config.yaml 的 flows.default 保持 ${JSON.stringify(flows.default)}，本次选择 ${JSON.stringify(selection.defaultFlow)} 未应用`);
  }
  if (config.output !== undefined) {
    const output = object(config.output, '.spec/config.yaml 的 output');
    if (typeof output.root === 'string' && output.root) {
      state.docsRoot = output.root;
      if (output.root !== selection.docsRoot) state.conflicts.push(`.spec/config.yaml 的 output.root 保持 ${JSON.stringify(output.root)}，本次选择 ${JSON.stringify(selection.docsRoot)} 未应用`);
    }
    if (output.features !== undefined) {
      const features = object(output.features, '.spec/config.yaml 的 output.features');
      if (typeof features.dir === 'string' && features.dir) state.featuresDir = features.dir;
    }
    if (output.changes !== undefined) {
      const changes = object(output.changes, '.spec/config.yaml 的 output.changes');
      if (typeof changes.dir === 'string' && changes.dir) state.changesDir = changes.dir;
    }
  }
  if (config.templates !== undefined) {
    const templates = object(config.templates, '.spec/config.yaml 的 templates');
    if (typeof templates.dir === 'string' && templates.dir) state.templatesDir = templates.dir;
  }
  state.variables = object(config.variables ?? {}, '.spec/config.yaml 的 variables');
  const userFile = await projectPath(root, '.spec/user.yaml');
  if (await exists(userFile)) {
    try {
      const user = await readYaml(userFile);
      const mode = user.features === undefined ? undefined : object(user.features, '.spec/user.yaml 的 features').mode;
      if (mode !== undefined && mode !== selection.featuresMode) state.conflicts.push(`.spec/user.yaml 的 features.mode 保持 ${JSON.stringify(mode)}，本次选择 ${JSON.stringify(selection.featuresMode)} 未应用；模式切换需另行确认，初始化不自动改写`);
      const currentProfile = user.initialization === undefined ? undefined : object(user.initialization, '.spec/user.yaml 的 initialization').copilotProfile;
      if (selection.copilotProfile !== undefined && currentProfile !== selection.copilotProfile) state.conflicts.push(`.spec/user.yaml 已存在，本次选择的 VS Code profile ${selection.copilotProfile} 未写入；doctor 将按已有记录检查，请手动更新 initialization.copilotProfile`);
    } catch (error) {
      state.conflicts.push(`.spec/user.yaml 已存在但无法解析，本次初始化保留原文件，请人工确认：${(error as Error).message}`);
    }
  }
  return state;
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

  // 先按流程声明与用户选择汇总需要检查的资源，再逐项探测真实存在性。
  const declaredScan = await collectFlowResources(root, chosen.flows, existing.variables);
  const declaredSkills = new Set<string>(chosen.skills);
  const declaredMcps = new Set<string>(chosen.mcps);
  const excludedSkills = new Set<string>();
  const excludedMcps = new Set<string>();
  for (const [flow, entry] of Object.entries(declaredScan.flowResources)) {
    // 已有项目流程不覆盖，其实际依赖仍需探测和记录，即使用户本次没有选择。
    const hasProjectFlow = await exists(await projectPath(root, `.spec/flows/${flow}.yaml`));
    for (const node of Object.values(entry.nodes)) {
      for (const skill of node.skills) {
        if (chosen.selectedResources && !chosen.selectedResources.skills.includes(skill)) excludedSkills.add(skill);
        if (!chosen.selectedResources || chosen.selectedResources.skills.includes(skill) || hasProjectFlow) declaredSkills.add(skill);
      }
      for (const mcp of node.mcp) {
        if (chosen.selectedResources && !chosen.selectedResources.mcps.includes(mcp)) excludedMcps.add(mcp);
        if (!chosen.selectedResources || chosen.selectedResources.mcps.includes(mcp) || hasProjectFlow) declaredMcps.add(mcp);
      }
    }
  }
  const resources = await probeResources(root, [...declaredSkills], [...declaredMcps], { copilotProfile: chosen.copilotProfile });
  const missingSkills = new Set(resources.skills.filter((item) => item.missing).map((item) => item.name));
  const missingMcps = new Set(resources.mcps.filter((item) => item.missing).map((item) => item.name));
  const actions: string[] = [];
  const removed: PrunedDeclaration[] = [];

  // 资源清单给出名字到来源的映射；缺失时按清单告知去哪取，清单不可用时退回通用提示。
  let catalog: ResourceCatalog | null = null;
  try {
    catalog = await loadCatalog(root);
  } catch (error) {
    warnings.push(`资源清单不可用，缺失资源只能给出通用指引：${(error as Error).message}`);
  }

  // 两处都查不到的技能一律不进入流程 YAML；先告诉用户去哪下载、装到哪里，再剔除声明。
  for (const name of missingSkills) {
    if (chosen.skillInstall === 'skip') {
      actions.push(`技能 ${name} 本次不安装（--skill-install skip），已从流程声明中剔除`);
      continue;
    }
    const target = chosen.skillInstall === 'shared' ? `公共 ${sharedSkillsRoot()}` : '项目 .agents/skills';
    const origin = catalog ? skillGuidance(catalog, name) : '来源未知';
    actions.push(`技能 ${name} 缺失：项目 .agents/skills 与公共 ${sharedSkillsRoot()} 都没有，已从流程声明中剔除。${origin}；执行 lm-spec skill install ${name} --to ${chosen.skillInstall} 获取到${target}后重新执行 lm-spec init`);
  }
  for (const name of missingMcps) {
    const guidance = catalog ? mcpGuidance(catalog, name) : `MCP ${name} 请在宿主配置（如 ~/.codex/config.toml 的 [mcp_servers.${name}]，或 VS Code mcp.json 的 servers.${name}）中配置后重新执行 lm-spec init`;
    actions.push(`MCP ${name} 缺失：宿主配置中没有该服务，已从流程声明中剔除。${guidance}`);
  }

  // 仍然缺失的资源不进入项目 YAML：生成剔除后的项目流程副本。
  const flowResources = declaredScan.flowResources;
  const staleFlows: string[] = [];
  for (const name of chosen.flows) {
    const pruned = await pruneFlowResources(root, name, missingSkills, missingMcps, excludedSkills, excludedMcps, existing.variables);
    removed.push(...pruned.removed);
    if (pruned.content === null) continue;
    const target = `.spec/flows/${name}.yaml`;
    if (await exists(await projectPath(root, target))) {
      skipped.push(target);
      staleFlows.push(name);
      warnings.push(`${target} 已存在，按不覆盖原则未改写，本次资源选择或缺失项剔除未应用；其中仍声明：${pruned.removed.map((item) => `${item.node} 的 ${item.kind} ${item.name}`).join('、')}。请按需手工调整后执行 lm-spec sync --flow ${name}`);
      continue;
    }
    files.push({ path: target, content: pruned.content, action: 'create' });
  }
  if (removed.length) {
    // 剔除后重新收集，保证 user.yaml 只登记真实可用的资源；未能改写的流程按缺失项过滤。
    const after = collectFlowResourcesFromContent(chosen.flows, files, declaredScan.flowResources, existing.variables);
    for (const [flow, entry] of Object.entries(after)) flowResources[flow] = entry;
    for (const name of staleFlows) {
      const nodes = flowResources[name]?.nodes ?? {};
      for (const node of Object.values(nodes)) {
        node.skills = node.skills.filter((skill) => !missingSkills.has(skill));
        node.mcp = node.mcp.filter((server) => !missingMcps.has(server));
      }
    }
    warnings.push(`流程资源存在 ${removed.length} 项拟剔除声明（未选择或不可用），详见 removed 与 actions；已有流程文件不覆盖`);
  }
  // user.yaml 只记录探测命中的资源，缺失项既不登记也不留在流程声明里。
  const available = {
    skills: [...declaredSkills].filter((name) => !missingSkills.has(name)),
    mcps: [...declaredMcps].filter((name) => !missingMcps.has(name)),
  };
  for (const item of declaredScan.warnings) {
    if (item.includes('没有声明技能或 MCP')) continue;
    warnings.push(item);
  }
  if (chosen.featuresMode === 'page' && chosen.pageSourceRoot === undefined) warnings.push(`未指定 pageSourceRoot，按默认值 ${DEFAULTS.pageSourceRoot} 写入 output.features.pageSourceRoot，请按项目实际页面目录确认`);

  for (const candidate of [
    { path: '.spec/config.yaml', content: stringify(configDocument(chosen), { lineWidth: 0, indent: 2 }) },
    { path: '.spec/user.yaml', content: stringify(userDocument(chosen, flowResources, available), { lineWidth: 0, indent: 2 }) },
  ]) {
    const already = await exists(await projectPath(root, candidate.path));
    files.push({ path: candidate.path, content: candidate.content, action: already ? 'skip-existing' : 'create' });
    if (already) skipped.push(candidate.path);
  }
  warnings.push(...existing.conflicts);

  const agentsFile = await projectPath(root, 'AGENTS.md');
  const agentsExists = await exists(agentsFile);
  const originalAgents = agentsExists ? await readFile(agentsFile, 'utf8') : null;
  // AGENTS.md 本体：create 写模板，use-existing 沿用，skip 不动；inject 交给下方标记段处理。
  if (chosen.agentsMd === 'create') {
    if (agentsExists) { skipped.push('AGENTS.md'); warnings.push('AGENTS.md 已存在，按不覆盖原则沿用原文件'); }
    else files.push({ path: 'AGENTS.md', content: agentsMdTemplate(), action: 'create' });
  } else if (chosen.agentsMd === 'use-existing') {
    if (agentsExists) skipped.push('AGENTS.md');
    else warnings.push('AGENTS.md 不存在，本次选择沿用已有文件，因此未生成');
  } else if (chosen.agentsMd === 'skip') {
    if (agentsExists) skipped.push('AGENTS.md');
    else warnings.push('已选择跳过 AGENTS.md，项目指令需由宿主或人工准备');
  }

  // 公共技能 lm-spec 总是安装（幂等：已存在不覆盖）；与 AGENTS.md 标记段解耦。
  let sharedSkill: InitPreview['sharedSkill'] = null;
  const targetDir = path.join(sharedSkillsRoot(), 'lm-spec');
  const filesToWrite: { path: string; content: string }[] = [];
  for (const relative of ['SKILL.md']) {
    if (!(await exists(path.join(targetDir, relative)))) filesToWrite.push({ path: relative, content: LMSPEC_SKILL_FILES[relative] });
  }
  if (!filesToWrite.length) warnings.push(`公共技能 lm-spec 已存在于 ${targetDir}，本次不覆盖`);
  else sharedSkill = { name: 'lm-spec', targetDir, files: filesToWrite };

  // 标记段注入只在 agentsMd === 'inject' 时进行：不存在则创建，已存在则合并（带原文校验）。
  if (chosen.agentsMd === 'inject') {
    const injected = injectAgentsMdSection(originalAgents);
    if (injected !== originalAgents) files.push({ path: 'AGENTS.md', content: injected, action: agentsExists ? 'merge' : 'create', ...(agentsExists ? { baseline: originalAgents } : {}) });
    else skipped.push('AGENTS.md 注入');
  }

  if (chosen.templates === 'copy') {
    for (const name of BUILTIN_TEMPLATE_NAMES) {
      const target = `${existing.templatesDir}/${name}.md`;
      if (await exists(await projectPath(root, target))) { skipped.push(target); continue; }
      try {
        files.push({ path: target, content: await readFile(builtinTemplatePath(name), 'utf8'), action: 'create' });
      } catch {
        warnings.push(`内置模板 ${name} 缺失，本项目将只使用包内版本，请确认 lm-spec 安装完整`);
      }
    }
  } else {
    warnings.push('本次未复制内置文档模板，流程节点套用模板时直接使用 lm-spec 包内版本；需要定制时执行 lm-spec init --templates copy');
  }
  if (available.mcps.length) warnings.push(`MCP ${available.mcps.join('、')} 已在宿主配置中命中，lm-spec 只登记名称，不安装服务也不修改宿主配置`);

  for (const candidate of [
    existing.docsRoot,
    `${existing.docsRoot}/${existing.featuresDir}`,
    `${existing.docsRoot}/${existing.changesDir}`,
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

function assertPreview(preview: InitPreviewInput): void {
  if (!isRecord(preview)) throw new Error('初始化预览无效，请重新预览');
  if (!Array.isArray(preview.files) || !Array.isArray(preview.directories) || !Array.isArray(preview.skipped) || !Array.isArray(preview.warnings)) throw new Error('初始化预览缺少文件、目录或未应用项，请重新预览');
  for (const file of preview.files) {
    if (!isRecord(file) || typeof file.path !== 'string' || typeof file.content !== 'string' || !['create', 'skip-existing', 'merge'].includes(file.action ?? '')) throw new Error(`初始化预览中的 ${file?.path ?? '未知路径'} 记录不完整，请重新预览`);
    if (file.action === 'merge' && typeof file.baseline !== 'string') throw new Error(`初始化预览中的 ${file.path} 缺少原文校验值，请重新预览`);
  }
  if (typeof preview.hash !== 'string' || !preview.hash) throw new Error('初始化预览缺少校验值，请重新预览');
  if (previewHash(preview) !== preview.hash) throw new Error('初始化预览已过期或内容变化，请重新预览后再应用');
}

/** 只写入 action 为 create 的文件与缺失目录；已存在目标一律保留原内容。 */
export async function applyInit(root: string, preview: InitPreview | InitPreviewInput): Promise<InitApplyResult> {
  assertPreview(preview);
  const directories = preview.directories ?? [];
  const skipped = preview.skipped ?? [];
  const targets: { path: string; absolute: string; content: string }[] = [];
  for (const file of preview.files) {
    if (file.action !== 'create') continue;
    const absolute = await projectPath(root, file.path);
    if (await exists(absolute)) throw new Error(`目标文件在预览之后已出现，为避免覆盖既有内容未执行写入，请重新预览：${file.path}`);
    targets.push({ path: file.path, absolute, content: file.content });
  }
  for (const file of preview.files) {
    if (file.action !== 'merge') continue;
    const absolute = await projectPath(root, file.path);
    if (!(await exists(absolute))) throw new Error(`目标文件在预览之后被移除，未执行合并，请重新预览：${file.path}`);
    if (await readFile(absolute, 'utf8') !== file.baseline) throw new Error(`${file.path} 在预览之后已变化，为避免覆盖未执行合并，请重新预览`);
    await writeFile(absolute, file.content, 'utf8');
  }
  const created: string[] = [];
  const madeDirectories: string[] = [];
  for (const directory of directories) {
    const absolute = await projectPath(root, directory);
    await mkdir(absolute, { recursive: true });
    madeDirectories.push(directory);
  }
  for (const target of targets) {
    await mkdir(path.dirname(target.absolute), { recursive: true });
    try {
      await writeFile(target.absolute, target.content, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') throw new Error(`目标文件在预览之后已出现，为避免覆盖既有内容未执行写入，请重新预览：${target.path}`, { cause: error });
      throw error;
    }
    created.push(target.path);
  }
  if (preview.sharedSkill?.files?.length) {
    const base = path.resolve(preview.sharedSkill.targetDir);
    for (const file of preview.sharedSkill.files) {
      const absolute = path.resolve(base, file.path);
      const relative = path.relative(base, absolute);
      if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) throw new Error(`公共技能文件路径越界：${file.path}`);
      if (await exists(absolute)) throw new Error(`公共技能文件在预览之后已出现，为避免覆盖未执行写入，请重新预览：${file.path}`);
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, file.content, { encoding: 'utf8', flag: 'wx' });
      created.push(`shared:${preview.sharedSkill.name}/${file.path}`);
    }
  }
  return { created, directories: madeDirectories, skipped };
}
