import { stringify } from 'yaml';
import type { PlainObject } from '../config/index.js';
import type { InitSelection, InitPreview } from './index.js';
import { DEFAULTS } from './defaults.js';

export function configDocument(selection: InitSelection, variables: PlainObject = {}, resources: PlainObject = { skills: [], mcps: [] }, flowResources: InitPreview['flowResources'] = {}): PlainObject {
  const pageSourceRoot = selection.pageSourceRoot ?? (selection.featuresMode === 'page' ? DEFAULTS.pageSourceRoot : DEFAULTS.pageSourceRoot);
  return {
    // 团队公共配置层，进 Git；个人差异写在 .spec/user.yaml 的同名键覆盖（该层不进 Git）。
    version: 2,
    flows: { enabled: selection.flows, default: selection.defaultFlow },
    features: { mode: selection.featuresMode },
    // 项目推荐资源与流程资源索引属于团队层；本机可用清单单独写到 user.yaml。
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
            design: [{ title: '{designTitle}', path: '{designDir}' }],
          },
        },
      },
      design: {
        dir: DEFAULTS.designsDir,
        folder: '{date}-{slug}-design',
        entry: 'index.md',
        specDir: 'spec',
        tasksDir: 'tasks',
        ledger: 'tasks.json',
        results: 'results/{taskId}.md',
        reworks: 'reworks/{taskId}/iteration-{attempt}.md',
        evidence: 'evidence/{nodeId}.md',
      },
    },
    templates: { dir: DEFAULTS.templatesDir },
    agents: { default: 'copilot', copilot: { command: 'code' }, dsh: { mode: 'headless', profile: 'headless' } },
  };
}

/**
 * 个人覆盖层 user.yaml（带注释头）：同名键覆盖 .spec/config.yaml，未写的沿用公共值。
 * config.yaml 保存团队推荐资源与 flowResources；本机可用清单写入 user.yaml 的 resources.skills/mcps。
 */
export function userDocument(resources?: { skills: string[]; mcps: string[] }, base?: PlainObject): string {
  if (base) {
    const migrated = { ...base };
    delete migrated.initialization;
    delete migrated.flowResources;
    const previousResources = migrated.resources && typeof migrated.resources === 'object' && !Array.isArray(migrated.resources)
      ? migrated.resources as PlainObject
      : {};
    migrated.version = 2;
    if (resources) migrated.resources = { ...previousResources, skills: resources.skills, mcps: resources.mcps };
    return [
      '# lm-spec 个人配置层：本机资源状态与个人覆盖，不进 Git。',
      '# resources.skills/mcps 由 init/setup 按本机可用情况同步。',
      stringify(migrated, { lineWidth: 0, indent: 2 }).trimEnd(),
    ].join('\n');
  }
  return [
    '# lm-spec 个人配置层：同名键覆盖 .spec/config.yaml 的团队默认，未写的沿用公共值。',
    '# 本文件属于个人定制，不进 Git（init 已把 .spec/user.yaml 加入 .gitignore）。',
    '# resources.skills/mcps 记录本机已确认可用的资源；setup/update user 会按探测结果更新。',
    '# resources.skillInstall / mcpTargets 团队默认在 config.yaml（随 Git 分发，换机器仍生效）；个人不同才在此覆盖（lm-spec config user 保存）。',
    '',
    'version: 2',
    ...(resources ? [
      'resources:',
      `  skills: ${JSON.stringify(resources.skills)}`,
      `  mcps: ${JSON.stringify(resources.mcps)}`,
    ] : []),
  ].join('\n');
}

