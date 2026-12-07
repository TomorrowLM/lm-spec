import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { parse } from 'yaml';
import { packageRoot, projectPath, validName, type PlainObject } from '../config/index.js';

/** 来源仓库：技能条目按 id 引用，避免重复写地址。 */
export interface CatalogSource {
  id: string;
  kind: 'git';
  url: string;
  /** 备用 SSH 地址：部分网络下 HTTPS 不可达而 SSH 可用。 */
  sshUrl?: string;
  ref?: string;
  display: string;
  /** 访问限制等说明，例如私有仓库需要权限。 */
  note?: string;
}

export interface CatalogSkill {
  name: string;
  source: string;
  /** 技能目录相对来源根目录的正斜杠路径，嵌套技能靠它定位。 */
  path: string;
}

/**
 * MCP 来源性质。lm-spec 不安装 MCP，这里只用于给出准确指引：
 * npm 可通过包名获取，http 是远程服务，local-gateway 由外部工具接入，
 * bundled 随宿主分发，unknown 表示来源尚未核实。
 */
export type McpKind = 'npm' | 'http' | 'local-gateway' | 'bundled' | 'unknown';

export interface CatalogMcp {
  name: string;
  kind: McpKind;
  installable: boolean;
  host: string;
  package?: string;
  url?: string;
  requiresAuth?: boolean;
  /** 建议写入宿主 MCP 配置的内容；不含任何凭据。 */
  config?: PlainObject;
  note?: string;
}

/** 没有远程仓库、随应用分发的技能：只记录由谁提供，不写本机安装路径。 */
export interface BundledSkill {
  name: string;
  providedBy: string;
  note?: string;
}

export interface ResourceCatalog {
  version: number;
  /** 清单文件位置，便于用户知道该改哪一份。 */
  file: string;
  sources: Record<string, CatalogSource>;
  skills: Record<string, CatalogSkill>;
  bundledSkills: Record<string, BundledSkill>;
  mcps: Record<string, CatalogMcp>;
}

function object(value: unknown, label: string): PlainObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是对象`);
  return value as PlainObject;
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`${label}必须是非空字符串`);
  return value.trim();
}

/** 清单内的路径必须是来源内的相对路径，避免读取来源之外的内容。 */
function safeSourcePath(value: unknown, label: string): string {
  const normalized = text(value, label).replace(/\\/g, '/').replace(/\/+$/, '');
  // . 表示来源目录本身就是技能目录（SKILL.md 在来源根）。
  if (normalized === '.') return '.';
  const raw = normalized;
  if (path.isAbsolute(raw) || raw.startsWith('/')) throw new Error(`${label}不能使用绝对路径：${value}`);
  for (const segment of raw.split('/')) {
    if (!segment || segment === '.') throw new Error(`${label}包含空的路径片段：${value}`);
    if (segment === '..') throw new Error(`${label}不能使用 ..：${value}`);
  }
  return raw;
}

const MCP_KINDS: McpKind[] = ['npm', 'http', 'local-gateway', 'bundled', 'unknown'];

function parseCatalog(raw: string, file: string): ResourceCatalog {
  const document = object(parse(raw, { uniqueKeys: true }), `资源清单 ${file}`);
  const version = document.version;
  if (version !== 1) throw new Error(`资源清单 ${file} 的 version 必须是 1`);

  const sources: Record<string, CatalogSource> = {};
  for (const [id, entry] of Object.entries(object(document.sources ?? {}, `${file} 的 sources`))) {
    validName(id, '来源 id');
    const item = object(entry, `来源 ${id}`);
    if (item.kind !== 'git') throw new Error(`来源 ${id} 的 kind 只能是 git；没有远程仓库的技能请写入 bundledSkills`);
    sources[id] = {
      id,
      kind: 'git',
      url: text(item.url, `来源 ${id} 的 url`),
      display: typeof item.display === 'string' && item.display ? item.display : id,
      ...(typeof item.sshUrl === 'string' && item.sshUrl ? { sshUrl: item.sshUrl } : {}),
      ...(typeof item.ref === 'string' && item.ref ? { ref: item.ref } : {}),
      ...(typeof item.note === 'string' && item.note ? { note: item.note } : {}),
    };
  }

  const skills: Record<string, CatalogSkill> = {};
  for (const [name, entry] of Object.entries(object(document.skills ?? {}, `${file} 的 skills`))) {
    validName(name, '清单中的技能名称');
    const item = object(entry, `技能 ${name}`);
    const source = text(item.source, `技能 ${name} 的 source`);
    if (!sources[source]) throw new Error(`技能 ${name} 引用了未定义的来源 ${source}`);
    skills[name] = { name, source, path: safeSourcePath(item.path ?? name, `技能 ${name} 的 path`) };
  }

  const mcps: Record<string, CatalogMcp> = {};
  for (const [name, entry] of Object.entries(object(document.mcps ?? {}, `${file} 的 mcps`))) {
    validName(name, '清单中的 MCP 名称');
    const item = object(entry, `MCP ${name}`);
    const kind = text(item.kind, `MCP ${name} 的 kind`) as McpKind;
    if (!MCP_KINDS.includes(kind)) throw new Error(`MCP ${name} 的 kind 无效：${kind}`);
    mcps[name] = {
      name,
      kind,
      installable: item.installable === true,
      host: typeof item.host === 'string' && item.host ? item.host : 'any',
      ...(typeof item.package === 'string' && item.package ? { package: item.package } : {}),
      ...(typeof item.url === 'string' && item.url ? { url: item.url } : {}),
      ...(item.requiresAuth === true ? { requiresAuth: true } : {}),
      ...(item.config && typeof item.config === 'object' ? { config: object(item.config, `MCP ${name} 的 config`) } : {}),
      ...(typeof item.note === 'string' && item.note ? { note: item.note } : {}),
    };
  }
  const bundledSkills: Record<string, BundledSkill> = {};
  for (const [name, entry] of Object.entries(object(document.bundledSkills ?? {}, `${file} 的 bundledSkills`))) {
    validName(name, '清单中的随应用分发技能名称');
    const item = object(entry, `技能 ${name}`);
    if (skills[name]) throw new Error(`技能 ${name} 同时出现在 skills 与 bundledSkills 中，请只保留一处`);
    bundledSkills[name] = {
      name,
      providedBy: text(item.providedBy, `技能 ${name} 的 providedBy`),
      ...(typeof item.note === 'string' && item.note ? { note: item.note } : {}),
    };
  }
  return { version: 1, file, sources, skills, bundledSkills, mcps };
}

/**
 * 读取资源清单。项目 `.spec/catalog.yaml` 覆盖包内默认清单，
 * `LM_SPEC_CATALOG` 可指向任意文件；两者都不存在时用包内 assets/catalog.yaml。
 */
export async function loadCatalog(root: string, environment: NodeJS.ProcessEnv = process.env): Promise<ResourceCatalog> {
  const candidates: string[] = [];
  if (environment.LM_SPEC_CATALOG) candidates.push(path.resolve(environment.LM_SPEC_CATALOG));
  candidates.push(await projectPath(root, '.spec/catalog.yaml'));
  candidates.push(path.join(packageRoot, 'assets', 'catalog.yaml'));
  for (const file of candidates) {
    let raw: string;
    try {
      raw = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
    return parseCatalog(raw, file);
  }
  throw new Error(`找不到资源清单，请确认 lm-spec 安装完整或提供 .spec/catalog.yaml（已查：${candidates.join('、')}）`);
}

/** 按名字查技能来源；未收录时返回 null，由调用方决定回退策略。 */
export function catalogSkill(catalog: ResourceCatalog, name: string): { skill: CatalogSkill; source: CatalogSource } | null {
  const skill = catalog.skills[name];
  if (!skill) return null;
  const source = catalog.sources[skill.source];
  return source ? { skill, source } : null;
}

/** 给缺失 MCP 生成可执行指引：能落到具体配置就给出配置，否则说明为什么不能代装。 */
export function mcpGuidance(catalog: ResourceCatalog, name: string): string {
  const entry = catalog.mcps[name];
  const location = '宿主 MCP 配置（如 ~/.codex/config.toml 的 [mcp_servers.<名>]，或 VS Code mcp.json 的 servers）';
  if (!entry) return `MCP ${name} 未收录在资源清单 ${catalog.file} 中，来源待核实。请在${location}中配置后重新执行 lm-spec init`;
  if (entry.installable) {
    return `MCP ${name} 可由 CLI 写入配置：执行 lm-spec mcp config ${name} --agent <id> --scope project|shared 选择宿主与位置（可用 id 与配置位置见 lm-spec agents），写入后重新执行 lm-spec init`;
  }
  if (entry.kind === 'npm' && entry.package) {
    return `MCP ${name} 来自 npm 包 ${entry.package}。lm-spec 不写宿主配置，请在${location}中加入该服务（命令 ${entry.config?.command ?? 'npx'} ${Array.isArray(entry.config?.args) ? entry.config?.args.join(' ') : entry.package}）后重新执行 lm-spec init`;
  }
  if (entry.kind === 'http' && entry.url) {
    return `MCP ${name} 是远程服务 ${entry.url}${entry.requiresAuth ? '，需要自行准备访问凭据' : ''}。请在${location}中加入该服务后重新执行 lm-spec init`;
  }
  if (entry.note) return `MCP ${name} 无法由 lm-spec 代为准备：${entry.note}`;
  return `MCP ${name} 来源待核实，请在${location}中配置后重新执行 lm-spec init`;
}

/** 给缺失技能生成来源说明：有远程仓库就报地址，随应用分发则说明装哪个应用。 */
export function skillGuidance(catalog: ResourceCatalog, name: string): string {
  const entry = catalogSkill(catalog, name);
  if (entry) {
    const auth = entry.source.note ? `（${entry.source.note}）` : '';
    return `清单登记来源 ${entry.source.url}${auth} 的 ${entry.skill.path}`;
  }
  const bundled = catalog.bundledSkills[name];
  if (bundled) return `该技能随 ${bundled.providedBy} 分发，没有远程仓库可下载。${bundled.note ?? ''}装好后重新执行 lm-spec init`;
  return `未收录在资源清单 ${catalog.file} 中，需先补进清单或用 --from 指定本地目录`;
}
