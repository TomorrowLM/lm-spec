import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { stringify } from 'yaml';
import { configDocument } from './init/config-document.js';
import { loadProject, packageRoot, projectPath, readYaml, resolveVariables, type PlainObject } from './config/index.js';
import { deepMerge } from './config/merge.js';
import { refreshCache } from './config/cache.js';

type UpgradeFile = { relative: string; absolute: string; before: string | null; content: string };

async function filesUnder(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...await filesUnder(file));
    else if (entry.isFile()) files.push(file);
  }
  return files;
}

async function readOptional(file: string): Promise<string | null> {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** 更新 CLI 管理的内置流程、模板与配置默认项；项目新增的自定义文件不会被删除。 */
export async function upgradeProject(root: string, preview = false): Promise<PlainObject> {
  const project = await loadProject(root);
  const rawConfig = await readYaml(await projectPath(root, '.spec/config.yaml'));
  const flowNames = project.config.flows.enabled;
  const bundledFlowDir = path.join(packageRoot, 'assets', 'flows');
  const files: UpgradeFile[] = [];
  const templateNames = new Set<string>();

  for (const name of flowNames) {
    const source = path.join(bundledFlowDir, `${name}.yaml`);
    const bundledContent = await readOptional(source);
    let flow: PlainObject;
    if (bundledContent !== null) {
      const relative = `.spec/flows/${name}.yaml`;
      const absolute = await projectPath(root, relative);
      const before = await readOptional(absolute);
      // 流程副本不存在时，项目直接使用包内默认；upgrade 只更新已有副本，不主动注入流程。
      if (before !== null) files.push({ relative, absolute, before, content: bundledContent });
      const rawFlow = await readYaml(source);
      const projectVariables = project.config.variables ?? {};
      const flowVariables = resolveVariables(rawFlow.variables ?? {}, projectVariables, {}, project.config);
      flow = resolveVariables(rawFlow, projectVariables, flowVariables, project.config);
    } else {
      // 自定义流程由项目维护；只读取其模板引用，不覆盖流程文件。
      flow = project.flows[name];
    }
    for (const node of flow.nodes ?? []) {
      for (const output of node.outputs ?? []) {
        if (typeof output?.template === 'string') templateNames.add(output.template);
      }
    }
  }

  const templateRoot = path.join(packageRoot, 'assets', 'templates');
  const templateDir = typeof project.config.templates?.dir === 'string' ? project.config.templates.dir : '.spec/templates';
  const bundledTemplates = new Map<string, string>();
  for (const source of await filesUnder(templateRoot)) {
    const name = path.relative(templateRoot, source).replaceAll('\\', '/').replace(/\.md$/i, '');
    bundledTemplates.set(name, source);
  }
  for (const flowName of flowNames) {
    const reworkName = `${flowName}/rework`;
    if (bundledTemplates.has(reworkName)) templateNames.add(reworkName);
  }
  for (const name of templateNames) {
    const source = bundledTemplates.get(name);
    if (!source) continue;
    const relative = path.posix.join(templateDir.replaceAll('\\', '/'), `${name}.md`);
    const absolute = await projectPath(root, relative);
    const before = await readOptional(absolute);
    // 只同步启用流程引用的模板：覆盖现有内置模板，并补齐缺失模板；其他自定义模板不动。
    files.push({ relative, absolute, before, content: await readFile(source, 'utf8') });
  }

  const selection = {
    flows: project.config.flows.enabled,
    defaultFlow: typeof rawConfig.flows?.default === 'string' ? rawConfig.flows.default : project.config.flows.default,
    featuresMode: rawConfig.features?.mode === 'page' ? 'page' as const : 'module' as const,
    docsRoot: typeof rawConfig.output?.root === 'string' ? rawConfig.output.root : 'docs',
    pageSourceRoot: rawConfig.output?.features?.pageSourceRoot,
  } as Parameters<typeof configDocument>[0];
  const defaults = configDocument(selection, rawConfig.variables ?? {}, rawConfig.resources ?? { skills: [], mcps: [] }, rawConfig.flowResources ?? {});
  const mergedConfig = deepMerge(defaults, rawConfig);
  const configPath = await projectPath(root, '.spec/config.yaml');
  const currentConfig = await readFile(configPath, 'utf8');
  const nextConfig = stringify(mergedConfig, { lineWidth: 0, indent: 2 });
  if (nextConfig !== currentConfig) files.push({ relative: '.spec/config.yaml', absolute: configPath, before: currentConfig, content: nextConfig });

  const changes = files.filter(file => file.before !== file.content).map(file => ({ file: file.relative, action: file.before === null ? 'create' : 'overwrite' }));
  if (preview) return { preview: true, changes, preservedCustomFiles: '只更新启用流程及其引用的内置模板；补齐缺失模板，保留其他自定义文件，不删除流程或模板文件', cache: '将于应用更新后重建' };

  // 先校验所有目标仍与预览时一致，避免并发修改被覆盖。
  for (const file of files) {
    if (await readOptional(file.absolute) !== file.before) throw new Error(`${file.relative} 在升级期间发生变化；未继续写入，请重新运行 lm-spec upgrade --preview`);
  }
  for (const file of files) {
    if (file.before === file.content) continue;
    await mkdir(path.dirname(file.absolute), { recursive: true });
    await writeFile(file.absolute, file.content, 'utf8');
  }
  const cache = await refreshCache(root);
  return { preview: false, updated: changes.map(item => item.file), cache };
}
