import { findSkill } from './skills/index.js';
import { findMcp } from '../mcp/config/probe.js';
import type { ResourceProbe } from './types.js';

type PlainObject = Record<string, unknown>;

/** 探测给定技能与 MCP 是否真实存在；同名资源在多个位置命中时全部返回。 */
export async function probeResources(root: string, skills: string[], mcps: string[], options: { copilotProfile?: string; mcpMode?: 'gateway' | 'local' } = {}): Promise<ResourceProbe> {
  const searched: ResourceProbe['searched'] = [];
  const skillResults = [];
  for (const name of [...new Set(skills)]) {
    const found = await findSkill(root, name, searched);
    skillResults.push({ name, found, missing: found.length === 0 });
  }
  // MCP 接入模式：local（默认）按宿主配置探测服务名；gateway 模式下清单可代理的服务视为可接入。
  // 显式传 mcpMode 时以传入值为准（init 尚未写盘）；未传时读项目合并配置。
  let proxyable = new Set<string>();
  const effectiveMode = options.mcpMode ?? await (async () => {
    try {
      const { readLayered } = await import('../project/config/index.js');
      const merged = await readLayered(root);
      return (merged.config.resources as PlainObject | undefined)?.mcpMode as string | undefined;
    } catch { return undefined; }
  })();
  if (effectiveMode === 'gateway') {
    try {
      const { loadCatalog } = await import('./catalog/index.js');
      const catalog = await loadCatalog(root);
      proxyable = new Set(Object.values(catalog.mcps).filter(entry => entry.proxy).map(entry => entry.name));
    } catch { /* 清单不可用时退回宿主配置探测 */ }
  }
  const mcpResults = [];
  for (const name of [...new Set(mcps)]) {
    if (proxyable.has(name)) {
      searched.push({ kind: 'mcp', location: `lm-spec 聚合网关（清单已登记 ${name}，凭据状态见 lm-spec credentials list）`, exists: true });
      mcpResults.push({ name, found: [{ name, file: 'lm-spec-gateway', display: 'lm-spec 聚合网关', host: 'lm-spec' }], missing: false });
      continue;
    }
    const found = await findMcp(root, name, searched, options);
    mcpResults.push({ name, found, missing: found.length === 0 });
  }
  return { skills: skillResults, mcps: mcpResults, searched };
}

