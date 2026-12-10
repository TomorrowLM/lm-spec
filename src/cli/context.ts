import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { loadProject, projectPath, validName, type FlowDefinition, type PlainObject, type ProjectConfig, type UserConfig } from '../config/index.js';

export interface DesignContext {
  root: string;
  config: ProjectConfig;
  user: UserConfig;
  flows: Record<string, FlowDefinition>;
  /** 旧单层格式（无 version:2 或含 initialization），需提示迁移到分层格式。 */
  legacy: boolean;
  docsRoot: string;
  featuresDir: string;
  designsDir: string;
  templatesDir: string;
  designId: string;
  /** 需求目录的绝对路径。 */
  designDir: string;
  /** 需求目录相对工作区根目录的 POSIX 路径，账本与占位符按此解析。 */
  designRef: string;
  flowName: string;
  flow: FlowDefinition;
  variables: PlainObject;
}

export interface ProjectContext {
  root: string;
  config: ProjectConfig;
  user: UserConfig;
  flows: Record<string, FlowDefinition>;
  /** 旧单层格式标记，见 DesignContext.legacy。 */
  legacy: boolean;
  docsRoot: string;
  featuresDir: string;
  designsDir: string;
  /** 项目文档模板目录，同名文件覆盖 lm-spec 内置模板。 */
  templatesDir: string;
  variables: PlainObject;
}

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export function slugify(value: string): string {
  const slug = value.trim().toLowerCase()
    .replace(/[\s_/\\]+/g, '-')
    .replace(/[^a-z0-9\u4e00-\u9fa5.-]+/g, '')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  if (!slug) throw new Error('需求标识无法生成有效 slug，请使用字母、数字或中文');
  return slug;
}

export function today(date = new Date()): string {
  const offset = new Date(date.getTime() + date.getTimezoneOffset() * 60000);
  return offset.toISOString().slice(0, 10);
}

export async function loadProjectContext(root: string): Promise<ProjectContext> {
  const loaded = await loadProject(root);
  const { config } = loaded;
  const docsRoot = config.output.root;
  const designsDir = path.posix.join(docsRoot, config.output.design.dir);
  const featuresDir = path.posix.join(docsRoot, config.output.features.dir);
  const templatesDir = String(config.templates?.dir ?? '.spec/templates').replace(/\\/g, '/').replace(/\/+$/, '');
  const variables = { ...(config.variables ?? {}), docsRoot, designsDir, changesDir: designsDir, featuresDir };
  return { root, ...loaded, docsRoot, designsDir, featuresDir, templatesDir, variables };
}

function baseVariables(context: ProjectContext | DesignContext): PlainObject {
  return { ...context.variables, docsRoot: context.docsRoot, designsDir: context.designsDir, changesDir: context.designsDir, featuresDir: context.featuresDir };
}

export function expandPlaceholders(value: string, variables: PlainObject, label: string): string {
  const missing = new Set<string>();
  const expanded = value.replace(/\{([a-zA-Z_][\w]*)\}/g, (match, name: string) => {
    const found = variables[name];
    if (typeof found !== 'string') { missing.add(name); return match; }
    return found;
  });
  if (missing.size) throw new Error(`${label} 使用了未定义的占位符: ${[...missing].join(', ')}`);
  return expanded;
}

export async function designFolder(context: ProjectContext, slug: string, date = today()): Promise<string> {
  if (!DATE_PATTERN.test(date)) throw new Error(`日期格式应为 YYYY-MM-DD，收到 ${date}`);
  const template = context.config.output.design.folder ?? '{date}-{slug}-design';
  const folder = expandPlaceholders(template, { date, slug }, 'output.design.folder');
  if (folder.includes('/') || folder.includes('\\')) throw new Error('output.design.folder 必须是单个目录名，不能包含路径分隔符');
  return path.posix.join(context.designsDir, folder);
}

/** 未显式指定 --flow 时按账本记录的流程打开，避免用默认流程解释节点。 */
export async function openDesign(root: string, designId: string, flowName?: string): Promise<DesignContext> {
  validName(designId, '需求标识');
  const base = await loadProjectContext(root);
  const designRef = base.designsDir + '/' + designId;
  const designDir = await projectPath(root, designRef);
  const ledgerName = base.config.output.design.ledger ?? 'tasks.json';
  const ledgerFile = path.join(designDir, ledgerName);
  let recorded: string | undefined;
  try {
    const ledger = JSON.parse(await readFile(ledgerFile, 'utf8')) as { flow?: unknown };
    if (typeof ledger.flow === 'string' && ledger.flow) recorded = ledger.flow;
  } catch (error: any) {
    if (error?.code !== 'ENOENT') throw new Error(`需求 ${designId} 的账本无法读取：${ledgerName}`);
    throw new Error(`需求 ${designId} 不存在或缺少 ${ledgerName}`);
  }
  const flow = flowName ?? recorded ?? base.config.flows.default;
  if (!base.config.flows.enabled.includes(flow)) throw new Error(`流程 ${flow} 未在 config.yaml 的 flows.enabled 中启用`);
  if (recorded && flowName && flowName !== recorded) throw new Error(`需求 ${designId} 的账本流程为 ${recorded}，不能用 --flow ${flowName} 打开`);
  return { ...base, designId, designDir, designRef, flowName: flow, flow: base.flows[flow] };
}

export interface Classification { level: 'full' | 'lightweight'; matched: string[]; source: string }

/**
 * 判定走完整还是轻量路径。classify.full 支持两种写法：
 * 字符串按关键词做大小写不敏感匹配；映射项用 keywords 列表，便于中英文与项目术语并存。
 * 未命中任何关键词时取 classify.default，缺省按完整路径处理。
 */
export function classifyChange(flow: FlowDefinition, text: string): Classification {
  const rules = flow.classify?.full ?? [];
  const haystack = text.toLowerCase();
  const matched: string[] = [];
  for (const rule of rules) {
    if (typeof rule === 'string') { if (rule && haystack.includes(rule.toLowerCase())) matched.push(rule); continue; }
    const keywords: string[] = [rule.name, ...(rule.keywords ?? [])].filter(item => typeof item === 'string' && item);
    const hit = keywords.find(keyword => haystack.includes(keyword.toLowerCase()));
    if (hit) matched.push(rule.name ?? hit);
  }
  if (matched.length) return { level: 'full', matched, source: '命中 classify.full 关键词' };
  const fallback = flow.classify?.default === 'lightweight' ? 'lightweight' : 'full';
  return { level: fallback, matched: [], source: fallback === 'lightweight' ? '未命中完整路径关键词，按 classify.default 走轻量' : '未命中完整路径关键词，按 classify.default 走完整' };
}

export async function createDesignContext(root: string, slug: string, flowName: string, date = today()): Promise<DesignContext> {
  const base = await loadProjectContext(root);
  if (!base.config.flows.enabled.includes(flowName)) throw new Error(`流程 ${flowName} 未在 config.yaml 的 flows.enabled 中启用`);
  const relativeDesign = await designFolder(base, slug, date);
  const designDir = await projectPath(root, relativeDesign);
  return {
    ...base,
    designId: path.posix.basename(relativeDesign),
    designDir,
    designRef: relativeDesign,
    flowName,
    flow: base.flows[flowName],
  };
}

export function nodeVariables(context: DesignContext, extra: PlainObject = {}): PlainObject {
  return {
    ...baseVariables(context),
    // 流程自身声明的变量（如 pageRegistry）也参与节点文本与产出路径展开，
    // 保证 instructions 里的 {pageRegistry} 与 outputs 用同一份解析结果。
    ...((context.flow as unknown as PlainObject).variables ?? {}),
    designDir: context.designRef,
    changeDir: context.designRef,
    designId: context.designId,
    changeId: context.designId,
    entryFile: designRelative(context, context.config.output.design.entry ?? 'index.md'),
    specDir: designRelative(context, context.config.output.design.specDir ?? 'spec'),
    tasksDir: designRelative(context, context.config.output.design.tasksDir ?? 'tasks'),
    nodeEvidence: context.config.output.design.evidence ?? 'evidence/{nodeId}.md',
    ...extra,
  };
}

export function designRelative(context: DesignContext, relativeInsideChange: string): string {
  return path.posix.join(context.designRef, relativeInsideChange);
}

export async function ledgerPath(context: DesignContext): Promise<string> {
  const name = context.config.output.design.ledger ?? 'tasks.json';
  const relativeLedger = designRelative(context, name);
  await projectPath(context.root, relativeLedger);
  return relativeLedger;
}

/**
 * 每次迭代必须落在不同文件，否则返工会覆盖历史记录。
 * 模板未包含 {attempt} 时，为首版之后的迭代自动追加迭代后缀。
 */
export function taskResultPath(context: DesignContext, taskId: string, attempt: number): string {
  const template = context.config.output.design.results ?? 'results/{taskId}.md';
  const relative = expandPlaceholders(template, { taskId, attempt: String(attempt) }, 'output.design.results');
  if (attempt <= 1 || template.includes('{attempt}')) return designRelative(context, relative);
  const extension = path.posix.extname(relative);
  return designRelative(context, `${relative.slice(0, relative.length - extension.length)}-iter${attempt}${extension || `-${attempt}`}`);
}

export function reworkPath(context: DesignContext, taskId: string, attempt: number): string {
  const template = context.config.output.design.reworks ?? 'reworks/{taskId}/iteration-{attempt}.md';
  return designRelative(context, expandPlaceholders(template, { taskId, attempt: String(attempt) }, 'output.design.reworks'));
}

export function evidencePath(context: DesignContext, nodeId: string): string {
  const template = context.config.output.design.evidence ?? 'evidence/{nodeId}.md';
  return designRelative(context, expandPlaceholders(template, { nodeId }, 'output.design.evidence'));
}

export function nodeOutputPaths(context: DesignContext, node: PlainObject, extra: PlainObject = {}): string[] {
  return nodeOutputSpecs(context, node, extra).map(item => item.file);
}

/** Replace the configured output design prefix with the concrete directory of the active design. */
function bindOutputFileToDesign(context: DesignContext, file: string): string {
  const prefix = path.posix.join(
    context.config.output.root,
    context.config.output.design.dir,
    context.config.output.design.folder ?? '{date}-{slug}-design',
  ).replace(/\\/g, '/');
  const normalized = file.replace(/\\/g, '/');
  if (normalized === prefix) return context.designRef;
  if (normalized.startsWith(`${prefix}/`)) {
    return path.posix.join(context.designRef, normalized.slice(prefix.length + 1));
  }
  return normalized;
}

/** 节点声明的输出路径与套用的模板名；模板名供 dispatch 在简报里附上文档骨架。 */
export function nodeOutputSpecs(context: DesignContext, node: PlainObject, extra: PlainObject = {}): { file: string; template?: string }[] {
  const variables = nodeVariables(context, { ...extra, nodeId: node.id, nodeEvidence: evidencePath(context, node.id) });
  const specs: { file: string; template?: string }[] = (node.outputs ?? []).map((output: PlainObject) => {
    if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error(`节点 ${node.id} 的 outputs 每项必须是对象`);
    const template = output.file;
    if (typeof template !== 'string' || !template.trim()) throw new Error(`节点 ${node.id} 的 outputs 缺少 file`);
    const declared = output.template;
    if (declared !== undefined && typeof declared !== 'string') throw new Error(`节点 ${node.id} 的 outputs.template 必须是字符串`);
    const boundFile = bindOutputFileToDesign(context, template);
    return { file: expandPlaceholders(boundFile, variables, `节点 ${node.id} 的输出文件`), ...(declared ? { template: declared } : {}) };
  });
  return specs;
}
