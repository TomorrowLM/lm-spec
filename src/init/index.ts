import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { packageRoot, projectPath, readLayered, readYaml, validName, type FeatureMode, type PlainObject, refreshCache } from '../config/index.js';
import { BUILTIN_TEMPLATE_NAMES, builtinTemplatePath, renderTemplate } from '../templates/index.js';
import { copySkillFiles, listSharedSkills, probeResources, sharedSkillsRoot, type ResourceProbe } from '../resources/index.js';
import { loadCatalog, mcpGuidance, skillGuidance, type ResourceCatalog } from '../resources/catalog.js';
import { pruneFlowResources, type PrunedDeclaration } from '../resources/prune.js';
import { collectFlowResources, collectFlowResourcesFromContent } from '../sync/index.js';
import { validProfileId } from '../resources/agents.js';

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
  /** MCP 接入模式：local（默认）逐个写宿主配置；gateway 宿主只配一条 lm-spec 聚合网关。 */
  mcpMode?: 'gateway' | 'local';
  /** MCP 写入目标团队默认：随 config.yaml 进 Git，换机器 clone 后 mcp config / setup 仍知道写哪个宿主。 */
  mcpTargets?: { agent: string; scope: string; profile?: string }[];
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
  mcpMode?: string;
  mcpTargets?: { agent: string; scope: string; profile?: string }[];
}

export interface InitFile {
  /** 相对项目根目录的路径，使用正斜杠。 */
  path: string;
  content: string;
  /** overwrite：init 直接重写已存在的受管文件（config.yaml / 旧格式 user.yaml）。 */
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
  /** init 直接重写的受管文件（config.yaml、旧格式 user.yaml）。 */
  overwritten: string[];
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
  const agentsMd = (input.agentsMd ?? 'inject') as AgentsMdChoice;
  if (!['inject', 'skip'].includes(agentsMd)) throw new Error("agentsMd 只能是 'inject' 或 'skip'");
  const templates = (input.templates ?? 'copy') as TemplatesChoice;
  if (!['copy', 'skip'].includes(templates)) throw new Error("templates 只能是 'copy' 或 'skip'");
  const skillInstall = (input.skillInstall ?? 'project') as SkillInstallChoice;
  if (!['project', 'shared', 'skip'].includes(skillInstall)) throw new Error("skillInstall 只能是 'project'、'shared' 或 'skip'");
  const docsRoot = input.docsRoot === undefined ? DEFAULTS.docsRoot : safeRelative(input.docsRoot, 'docsRoot');
  const pageSourceRoot = input.pageSourceRoot === undefined ? undefined : safeRelative(input.pageSourceRoot, 'pageSourceRoot');
  if (pageSourceRoot !== undefined && input.featuresMode !== 'page') throw new Error('pageSourceRoot 仅在 featuresMode 为 page 时使用');
  const selected = input.selectedResources === undefined ? undefined : object(input.selectedResources, 'selectedResources');
  if (input.copilotProfile !== undefined && input.copilotProfile !== 'default') validProfileId(input.copilotProfile);
  const mcpMode = (input.mcpMode ?? 'local') as 'gateway' | 'local';
  if (!['gateway', 'local'].includes(mcpMode)) throw new Error("mcpMode 只能是 'gateway' 或 'local'");
  let mcpTargets: { agent: string; scope: string; profile?: string }[] | undefined;
  if (input.mcpTargets !== undefined) {
    if (!Array.isArray(input.mcpTargets)) throw new Error('mcpTargets 必须是列表');
    mcpTargets = input.mcpTargets.map(item => {
      const target = object(item, 'mcpTargets 中的目标');
      validName(target.agent, 'mcpTargets 的 agent');
      if (target.scope !== 'project' && target.scope !== 'shared') throw new Error("mcpTargets 的 scope 只能是 'project' 或 'shared'");
      // VS Code profile id 可能形如 -464ae2bb，用与 copilotProfile 相同的校验。
      if (target.profile !== undefined && target.profile !== 'default') validProfileId(target.profile);
      return { agent: target.agent, scope: target.scope, ...(target.profile !== undefined ? { profile: target.profile as string } : {}) };
    });
  }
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
    mcpMode,
    ...(mcpTargets?.length ? { mcpTargets } : {}),
  };
}

function configDocument(selection: InitSelection, variables: PlainObject = {}, resources: PlainObject = { skills: [], mcps: [] }, flowResources: InitPreview['flowResources'] = {}): PlainObject {
  const pageSourceRoot = selection.pageSourceRoot ?? (selection.featuresMode === 'page' ? DEFAULTS.pageSourceRoot : DEFAULTS.pageSourceRoot);
  return {
    // 团队公共配置层，进 Git；个人差异写在 .spec/user.yaml 的同名键覆盖（该层不进 Git）。
    version: 2,
    flows: { enabled: selection.flows, default: selection.defaultFlow },
    features: { mode: selection.featuresMode },
    // 团队资源集与流程资源索引都落在团队层：B clone 即继承，无需重复 init。
    // copilotProfile 作为团队默认写入，个人可在 user.yaml 覆盖。
    resources,
    flowResources,
    // 覆盖重写时保留原有项目变量，流程里的 {project.x} 才不会失效。
    ...(Object.keys(variables).length ? { variables } : {}),
    output: {
      root: selection.docsRoot,
      features: {
        dir: DEFAULTS.featuresDir,
        overview: DEFAULTS.overview,
        pageSourceRoot,
        page: DEFAULTS.page,
        module: DEFAULTS.module,
        feature: DEFAULTS.feature,
        // 页面注册表：路由与设计文档的索引。entry 是条目格式约定（key 为页面标识），
        // 占位符由执行时上下文代入；children 与 entry 同结构递归。
        registry: {
          file: 'pages.yaml',
          entry: {
            title: '{pageTitle}',
            path: '{routePath}',
            description: '{description}',
            design: [{ title: '{changeTitle}', path: '{changeDir}' }],
          },
        },
      },
      design: {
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

/**
 * 个人覆盖层 user.yaml（带注释头）：同名键覆盖 .spec/config.yaml，未写的沿用公共值。
 * 团队资源集（resources.skills/mcps、flowResources、copilotProfile 默认）现在都落在 config.yaml；
 * 本文件默认几乎为空，只在个人需要定制时取消注释填写——例如整体重写 resources.skills 精简掉不想要的技能。
 */
function userDocument(): string {
  return [
    '# lm-spec 个人配置层：同名键覆盖 .spec/config.yaml 的团队默认，未写的沿用公共值。',
    '# 本文件属于个人定制，不进 Git（init 已把 .spec/user.yaml 加入 .gitignore）。',
    '# 团队资源集与流程资源索引（resources.skills/mcps、flowResources）默认在 config.yaml；个人不想要某些技能/MCP 时，',
    '# 取消下方注释并整体重写为自己要用的清单（数组是整体替换，不是追加）。',
    '# resources:',
    '#   skills: [an-ui, brainstorming]   # 只保留你要的技能，去掉即豁免',
    '#   mcps: [gitnexus]                 # 只保留你要的 MCP',
    '#   copilotProfile: "<你的 profile>"  # 本机 VS Code profile 与团队默认不同时才填',
    '# resources.skillInstall / mcpTargets 团队默认在 config.yaml（随 Git 分发，换机器仍生效）；个人不同才在此覆盖（lm-spec user config 保存）。',
    '',
    'version: 2',
  ].join('\n');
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

/** 公共 lm-spec 技能随包分发在 assets/skills/lm-spec/，文案不再硬编码在源码里。 */
function builtinSkillFilePath(name: string): string {
  return path.join(packageRoot, 'assets', 'skills', 'lm-spec', name);
}

/**
 * 按本次初始化的用户选择渲染技能文案：流程名、默认流程、文档目录、
 * 功能说明模式与已登记资源会代入模板占位符。
 * 模板缺失返回 null 由调用方降级；存在未定义占位符说明模板与代码不同步，直接报错。
 */
async function lmSpecSkillContent(selection: InitSelection, available: { skills: string[]; mcps: string[] }): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(builtinSkillFilePath('SKILL.md'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    return null;
  }
  const listed = [
    available.skills.length ? `技能 ${available.skills.join('、')}` : '',
    available.mcps.length ? `MCP ${available.mcps.join('、')}` : '',
  ].filter(Boolean);
  const { text, unresolved } = renderTemplate(raw, {
    flows: selection.flows.join('、'),
    defaultFlow: selection.defaultFlow,
    docsRoot: selection.docsRoot,
    featuresModeLabel: selection.featuresMode === 'page' ? '按页面组织' : '按模块或能力组织',
    resourceLine: listed.length ? `已登记可用${listed.join('、')}。` : '未登记额外技能与 MCP。',
  });
  if (unresolved.length) throw new Error(`公共技能模板存在未定义占位符：${unresolved.join('、')}`);
  return text;
}

/** 受管理段落：重复注入不重复追加；标记被手工改坏时拒绝，不猜原意。 */
function injectAgentsMdSection(original: string | null): string {
  const section = [
    AGENTS_MD_BEGIN,
    '以下内容由 lm-spec 初始化管理，请勿在标记内手工修改。',
    '',
    '- 需求、方案、任务与验收按 lm-spec 技能的流程执行。',
    '- 缺少必要资源时如实标注为未验证或 blocked，不编造资料。',
    '- 本项目依赖 lm-spec CLI（命令 `lm-spec`）。命令不存在时先安装（需 Node ≥ 24.9）：',
    '  `git clone https://github.com/TomorrowLM/lm-spec.git && cd lm-spec && npm install && npm run build && npm link`，',
    '  然后在项目根执行 `lm-spec setup` 补齐本机技能与 MCP 配置，再开始需求开发。',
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
    const expected = `${AGENTS_MD_BEGIN}\n以下内容由 lm-spec 初始化管理，请勿在标记内手工修改。\n\n- 需求、方案、任务与验收按 lm-spec 技能的流程执行。\n- 缺少必要资源时如实标注为未验证或 blocked，不编造资料。\n- 本项目依赖 lm-spec CLI（命令 \`lm-spec\`）。命令不存在时先安装（需 Node ≥ 24.9）：\n  \`git clone https://github.com/TomorrowLM/lm-spec.git && cd lm-spec && npm install && npm run build && npm link\`，\n  然后在项目根执行 \`lm-spec setup\` 补齐本机技能与 MCP 配置，再开始需求开发。\n${AGENTS_MD_END}`.trim();
    if (managed !== expected) {
      // 标记仍配对但内容被人工调整时按幂等处理：段落所有权已明确，不覆盖用户补充内容。
      if (!managed.startsWith(AGENTS_MD_BEGIN) || !managed.endsWith(AGENTS_MD_END)) {
        throw new Error('AGENTS.md 中的 lm-spec 标记段落已被修改，请手工合并后再重新注入');
      }
    }
    return original;
  }
  if (original.includes(AGENTS_MD_LEGACY_BEGIN)) throw new Error('AGENTS.md 中的 lm-spec 标记不完整，请手工修复后再注入');
  // 管理段放在文件开头：长文档末尾的指引容易被模型忽略，自举引导必须最先被读到。
  return `${section}${original.replace(/^\s+/, '')}`;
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
  /** 本次 init 后的生效目录与项目变量；config 被覆盖，个人层保留项参与合并。 */
  docsRoot: string;
  featuresDir: string;
  changesDir: string;
  templatesDir: string;
  variables: PlainObject;
  /** 仅公共层 config.yaml 原有变量；覆盖重写时原样保留，不混入个人层。 */
  configVariables: PlainObject;
  conflicts: string[];
  /** 已有 user.yaml 的判定结果与保留内容。 */
  userLayer: { action: 'create' | 'skip-existing' | 'overwrite'; kept: PlainObject; note: string | null };
  /** config.yaml 存在但无法解析，本次保留原文件不覆盖。 */
  configUnreadable?: boolean;
}

/**
 * 读取已有个人覆盖层，决定 user.yaml 本次动作并给出说明。
 * - 不存在：create。
 * - 新分层格式（version 2、无 initialization 且不含 flowResources）：保留个人定制（skip-existing），返回其内容参与生效合并。
 * - 旧版分层格式（version 2 但把 resources/flowResources 写在个人层）：迁移为新的空模板（overwrite），
 *   资源清单由本次 init 重新生成写入 config.yaml 团队层，个人层不再保留这些机器相关的旧值。
 * - 旧单层格式（含 initialization）：升级为分层文档（overwrite），资源声明由本次探测写入 config。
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
    // 旧版把 resources/flowResources 写在个人层：检测到 flowResources 即迁移，个人层重置为空模板（kept={}），
    // 资源清单改由本次 init 写入 config.yaml；个人真正需要的覆盖项在迁移后由用户自行按需填写。
    if (parsed.initialization !== undefined || parsed.flowResources !== undefined) {
      return { action: 'overwrite', kept: {}, note: '.spec/user.yaml 原把资源清单（resources/flowResources）写在个人层，本次已迁移到 config.yaml 团队层；个人层重置为空模板，如需个人豁免请在新版 user.yaml 整体重写 resources.skills/mcps。' };
    }
    return { action: 'skip-existing', kept: parsed, note: null };
  }
  // 旧单层格式：升级为分层文档；资源声明由本次探测写入 config，不再保留 initialization 里的机器相关记录。
  return {
    action: 'overwrite',
    kept: {},
    note: '.spec/user.yaml 为旧格式，本次已升级为空模板：团队资源集写入 config.yaml，个人层只保留真正想覆盖的内容（如需个人豁免请整体重写 resources.skills/mcps）。',
  };
}

/**
 * 读取已有配置，算出本次 init 后的生效目录与个人覆盖层动作。
 * - config.yaml 是 init 生成的默认配置：本次选择会直接覆盖它，因此生效值取本次选择。
 * - user.yaml 保留个人定制：新分层格式原样保留并参与生效合并；旧单层格式升级为新的个人层。
 * - 无法解析的文件保留不动，只记冲突说明。
 */
async function readExistingState(root: string, selection: InitSelection): Promise<ExistingState> {
  const state: ExistingState = {
    docsRoot: selection.docsRoot,
    featuresDir: DEFAULTS.featuresDir,
    changesDir: DEFAULTS.changesDir,
    templatesDir: DEFAULTS.templatesDir,
    variables: {},
    configVariables: {},
    conflicts: [],
    userLayer: { action: 'create', kept: {}, note: null },
  };
  const configFile = await projectPath(root, '.spec/config.yaml');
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
  if (typeof keptOutputDesign.dir === 'string' && keptOutputDesign.dir) state.changesDir = keptOutputDesign.dir;
  if (typeof keptTemplates.dir === 'string' && keptTemplates.dir) state.templatesDir = keptTemplates.dir;
  if (typeof keptOutput.root === 'string' && keptOutput.root) state.docsRoot = keptOutput.root;
  const keptVariables = isRecord(userLayer.kept.variables) ? userLayer.kept.variables : {};

  // 已存在的 config.yaml：解析成功则保留其 variables（覆盖重写时不丢项目变量），解析失败则保留原文件不覆盖。
  let configVariables: PlainObject = {};
  if (await exists(configFile)) {
    try {
      const existingConfig = await readYaml(configFile);
      configVariables = isRecord(existingConfig.variables) ? existingConfig.variables : {};
    } catch (error) {
      state.conflicts.push(`.spec/config.yaml 已存在但无法解析，本次初始化保留原文件，请人工确认：${(error as Error).message}`);
      state.configUnreadable = true;
    }
  }
  // 个人层的 variables 覆盖公共层同名键参与生效解析；写回 config 只用公共层原有变量，避免把个人定制并入团队层。
  state.variables = { ...configVariables, ...keptVariables };
  state.configVariables = configVariables;
  if (typeof keptFeatures.mode === 'string' && keptFeatures.mode !== selection.featuresMode) {
    state.conflicts.push(`个人层 user.yaml 的 features.mode 保持 ${JSON.stringify(keptFeatures.mode)}，本次选择 ${JSON.stringify(selection.featuresMode)} 只写入 config.yaml 团队默认，生效值仍以个人层为准`);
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
  // gateway 模式下清单可代理的 MCP 视为可接入（宿主只需一条 lm-spec 服务）；local 模式按宿主配置逐个探测。
  const resources = await probeResources(root, [...declaredSkills], [...declaredMcps], { copilotProfile: chosen.copilotProfile, mcpMode: chosen.mcpMode ?? 'local' });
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
  // 团队资源集只记录探测命中的资源，缺失项既不登记也不留在流程声明里；现在写入 config.yaml 团队层。
  const available = {
    skills: [...declaredSkills].filter((name) => !missingSkills.has(name)),
    mcps: [...declaredMcps].filter((name) => !missingMcps.has(name)),
  };
  for (const item of declaredScan.warnings) {
    if (item.includes('没有声明技能或 MCP')) continue;
    warnings.push(item);
  }
  if (chosen.featuresMode === 'page' && chosen.pageSourceRoot === undefined) warnings.push(`未指定 pageSourceRoot，按默认值 ${DEFAULTS.pageSourceRoot} 写入 output.features.pageSourceRoot，请按项目实际页面目录确认`);

  // copilotProfile 团队默认取本次探测/选择结果；个人差异留在 user.yaml 由 deepMerge 覆盖。
  const teamProfile = chosen.copilotProfile;
  const resourcesForConfig: PlainObject = {
    skills: available.skills,
    mcps: available.mcps,
    mcpMode: chosen.mcpMode ?? 'local',
    // 团队默认安装位置随 config.yaml 进 Git：换机器 clone 后 skill install / setup 仍知道往哪装。
    // skip 表示本次不补装，不是持久位置，落盘时归为默认 project；个人差异由 user.yaml 覆盖。
    skillInstall: chosen.skillInstall === 'shared' ? 'shared' : 'project',
    // MCP 写入目标同理：团队默认进 Git，个人差异（如本机 profile）由 user.yaml 覆盖。
    ...(chosen.mcpTargets?.length ? { mcpTargets: chosen.mcpTargets } : {}),
    ...(teamProfile ? { copilotProfile: teamProfile } : {}),
  };

  // config.yaml 是 init 生成的默认配置：已存在时直接重写为本次选择（保留 variables），并承载团队资源集与 flowResources；无法解析才保留不动。
  const configContent = stringify(configDocument(chosen, existing.configVariables, resourcesForConfig, flowResources), { lineWidth: 0, indent: 2 });
  const configAbsolute = await projectPath(root, '.spec/config.yaml');
  if (existing.configUnreadable) {
    files.push({ path: '.spec/config.yaml', content: configContent, action: 'skip-existing' });
    skipped.push('.spec/config.yaml');
  } else if (await exists(configAbsolute)) {
    files.push({ path: '.spec/config.yaml', content: configContent, action: 'overwrite', baseline: await readFile(configAbsolute, 'utf8') });
  } else {
    files.push({ path: '.spec/config.yaml', content: configContent, action: 'create' });
  }

  // user.yaml 按个人层判定处理：新格式保留个人覆盖键，旧格式/旧版分层迁移为空模板，不存在则新建。
  const userLayer = existing.userLayer;
  const userContent = userDocument();
  if (userLayer.action === 'skip-existing') {
    files.push({ path: '.spec/user.yaml', content: userContent, action: 'skip-existing' });
    skipped.push('.spec/user.yaml');
  } else if (userLayer.action === 'overwrite') {
    files.push({ path: '.spec/user.yaml', content: userContent, action: 'overwrite', baseline: await readFile(await projectPath(root, '.spec/user.yaml'), 'utf8') });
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

  // 公共技能 lm-spec 是包内生成的受管资源，init 按当前项目选择覆盖；普通技能安装仍不覆盖。
  let sharedSkill: InitPreview['sharedSkill'] = null;
  const targetDir = path.join(sharedSkillsRoot(), 'lm-spec');
  const skillContent = await lmSpecSkillContent(chosen, available);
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
    if (!isRecord(file) || typeof file.path !== 'string' || typeof file.content !== 'string' || !['create', 'skip-existing', 'merge', 'overwrite'].includes(file.action ?? '')) throw new Error(`初始化预览中的 ${file?.path ?? '未知路径'} 记录不完整，请重新预览`);
    if ((file.action === 'merge' || file.action === 'overwrite') && typeof file.baseline !== 'string') throw new Error(`初始化预览中的 ${file.path} 缺少原文校验值，请重新预览`);
  }
  if (typeof preview.hash !== 'string' || !preview.hash) throw new Error('初始化预览缺少校验值，请重新预览');
  if (previewHash(preview) !== preview.hash) throw new Error('初始化预览已过期或内容变化，请重新预览后再应用');
}

/**
 * 写入 action 为 create / merge / overwrite 的文件与缺失目录。
 * create 用 wx 标志拒写已出现的目标；merge/overwrite 先校验原文基线，预览后被改动则中止。
 */
export async function applyInit(root: string, preview: InitPreview | InitPreviewInput): Promise<InitApplyResult> {
  assertPreview(preview);
  const directories = preview.directories ?? [];
  const skipped = preview.skipped ?? [];
  const created: string[] = [];
  const overwritten: string[] = [];
  const targets: { path: string; absolute: string; content: string }[] = [];
  for (const file of preview.files) {
    if (file.action !== 'create') continue;
    const absolute = await projectPath(root, file.path);
    if (await exists(absolute)) throw new Error(`目标文件在预览之后已出现，为避免覆盖既有内容未执行写入，请重新预览：${file.path}`);
    targets.push({ path: file.path, absolute, content: file.content });
  }
  for (const file of preview.files) {
    if (file.action !== 'merge' && file.action !== 'overwrite') continue;
    const absolute = await projectPath(root, file.path);
    if (!(await exists(absolute))) throw new Error(`目标文件在预览之后被移除，未执行写入，请重新预览：${file.path}`);
    if (await readFile(absolute, 'utf8') !== file.baseline) throw new Error(`${file.path} 在预览之后已变化，为避免覆盖未执行写入，请重新预览`);
    await writeFile(absolute, file.content, 'utf8');
    if (file.action === 'overwrite') overwritten.push(file.path);
  }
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
      await mkdir(path.dirname(absolute), { recursive: true });
      await writeFile(absolute, file.content, 'utf8');
      created.push(`shared:${preview.sharedSkill.name}/${file.path}`);
    }
  }
  const cache = await refreshCache(root);
  created.push(cache.configPath, ...cache.flowPaths);
  return { created, overwritten, directories: madeDirectories, skipped };
}
