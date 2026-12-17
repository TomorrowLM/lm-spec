import { mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { configDocument, projectDocument } from './init/config-document.js';
import { validTemplateId } from '../documents/templates/index.js';
import { loadFlow, loadProjectConfig, packageRoot, projectPath, readYaml, resolveVariables, type PlainObject } from './config/index.js';
import { deepMerge, isPlain } from './config/merge.js';
import { LEGACY_PROJECT_SETTINGS_PATH, PROJECT_SETTINGS_PATH, mergeProjectSettings } from './config/project-settings.js';
import { refreshCache } from './config/cache.js';
import { previewUserSettings } from './config/user-resources.js';

type UpgradeFile = { relative: string; absolute: string; before: string | null; content: string | null };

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

function removeLegacyFeatureSettings(content: string): string {
  const document = parseDocument(content, { uniqueKeys: true });
  if (document.errors.length) throw new Error(`无法解析 .spec/user.yaml：${document.errors[0].message}`);
  const value = document.toJS() as PlainObject;
  const hasFeatures = value.features !== undefined || (isPlain(value.output) && value.output.features !== undefined);
  if (!hasFeatures) return content;
  document.deleteIn(['features']);
  document.deleteIn(['output', 'features']);
  const output = isPlain(value.output) ? value.output : {};
  if (Object.keys(output).length === 1 && output.features !== undefined) document.deleteIn(['output']);
  return document.toString({ lineWidth: 120 });
}

/** 更新 CLI 管理的内置流程、模板与配置默认项；项目新增的自定义文件不会被删除。 */
export async function upgradeProject(root: string, preview = false): Promise<PlainObject> {
  // 升级会用包内版本替换启用的内置流程副本，先只校验项目配置，避免旧流程字段阻止迁移。
  const project = await loadProjectConfig(root);
  const rawConfig = await readYaml(await projectPath(root, '.spec/config.yaml'));
  const legacySettingsPath = await projectPath(root, LEGACY_PROJECT_SETTINGS_PATH);
  const rawLegacySettingsText = await readOptional(legacySettingsPath);
  const rawLegacySettings = rawLegacySettingsText === null ? {} : await readYaml(legacySettingsPath);
  const projectSettingsPath = await projectPath(root, PROJECT_SETTINGS_PATH);
  const rawProjectSettingsText = await readOptional(projectSettingsPath);
  const rawProjectSettings = rawProjectSettingsText === null ? {} : await readYaml(projectSettingsPath);
  const bundledProjectSettings = await readYaml(path.join(packageRoot, 'assets', 'project.yaml'));
  // Personal flow and output overrides must not leak back into shared project files.
  const flowNames = Array.isArray(rawConfig.flows?.enabled)
    ? rawConfig.flows.enabled.filter((name: unknown): name is string => typeof name === 'string')
    : project.config.flows.enabled;
  const legacyVariables = {
    ...(rawConfig.variables ? { variables: rawConfig.variables } : {}),
    ...(rawConfig.output ? { output: rawConfig.output } : {}),
    ...(rawConfig.templates ? { templates: rawConfig.templates } : {}),
  };
  const teamProjectSettings = mergeProjectSettings(bundledProjectSettings, legacyVariables, rawLegacySettings, rawProjectSettings);
  const teamOutput = isPlain(teamProjectSettings.output) ? teamProjectSettings.output : {};
  const oldTeamResources = isPlain(rawConfig.resources) ? rawConfig.resources : {};
  const teamResources = { ...oldTeamResources };
  delete teamResources.skillInstall;
  delete teamResources.mcpMode;
  delete teamResources.mcpTargets;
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
      const projectVariables = teamProjectSettings.variables ?? {};
      const flowVariables = resolveVariables(rawFlow.variables ?? {}, projectVariables, {}, project.config);
      flow = resolveVariables(rawFlow, projectVariables, flowVariables, project.config);
    } else {
      // 自定义流程由项目维护；只读取其模板引用，不覆盖流程文件。
      flow = await loadFlow(root, name, project.config.variables ?? {}, project.config);
    }
    if (flow.requiredTemplates !== undefined) {
      if (!Array.isArray(flow.requiredTemplates)) throw new Error(`流程 ${name} 的 requiredTemplates 必须是模板 ID 列表`);
      for (const template of flow.requiredTemplates) {
        validTemplateId(template, `流程 ${name} 的 requiredTemplates`);
        templateNames.add(template);
      }
    }
    for (const node of flow.nodes ?? []) {
      for (const output of node.outputs ?? []) {
        if (typeof output?.template === 'string') templateNames.add(output.template);
      }
    }
  }

  const templateRoot = path.join(packageRoot, 'assets', 'templates');
  const teamTemplates = isPlain(teamProjectSettings.templates) ? teamProjectSettings.templates : {};
  const templateDir = typeof teamTemplates.dir === 'string' ? teamTemplates.dir : '.spec/templates';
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
    flows: flowNames,
    defaultFlow: typeof rawConfig.flows?.default === 'string' ? rawConfig.flows.default : flowNames[0],
    docsRoot: typeof teamOutput.root === 'string' ? teamOutput.root : 'docs',
  } as Parameters<typeof configDocument>[0];
  const defaults = configDocument(selection, {}, teamResources, rawConfig.flowResources ?? {});
  const cleanConfig = { ...rawConfig };
  const teamAgentRecommendation = isPlain(rawConfig.agents) && typeof rawConfig.agents.recommended === 'string'
    ? { recommended: rawConfig.agents.recommended }
    : undefined;
  delete cleanConfig.output;
  delete cleanConfig.variables;
  delete cleanConfig.templates;
  delete cleanConfig.agents;
  delete cleanConfig.features;
  if (teamAgentRecommendation) cleanConfig.agents = teamAgentRecommendation;
  cleanConfig.resources = teamResources;
  const mergedConfig = deepMerge(defaults, cleanConfig);
  const configPath = await projectPath(root, '.spec/config.yaml');
  const currentConfig = await readFile(configPath, 'utf8');
  const nextConfig = stringify(mergedConfig, { lineWidth: 0, indent: 2 });
  if (nextConfig !== currentConfig) files.push({ relative: '.spec/config.yaml', absolute: configPath, before: currentConfig, content: nextConfig });

  const nextProjectSettings = stringify(projectDocument(selection, teamProjectSettings, bundledProjectSettings), { lineWidth: 0, indent: 2 });
  if (nextProjectSettings !== rawProjectSettingsText) {
    files.push({ relative: PROJECT_SETTINGS_PATH, absolute: projectSettingsPath, before: rawProjectSettingsText, content: nextProjectSettings });
  }
  // 迁移先写好规范化的 project.yaml，再删除旧文件；并发检查在所有写入前统一完成。
  if (rawLegacySettingsText !== null) {
    files.push({ relative: LEGACY_PROJECT_SETTINGS_PATH, absolute: legacySettingsPath, before: rawLegacySettingsText, content: null });
  }

  // Move machine-specific settings from older config.yaml files into user.yaml.
  const user = project.user as PlainObject;
  const userResources = isPlain(user.resources) ? user.resources : {};
  const migration: {
    agents?: string[];
    skillInstall?: 'project' | 'shared';
    mcpMode?: 'gateway' | 'local';
    mcpTargets?: { agent: string; scope: 'project' | 'shared'; profile?: string }[];
  } = {};
  if (user.agents === undefined && isPlain(rawConfig.agents)) {
    const enabled = Array.isArray(rawConfig.agents.enabled)
      ? rawConfig.agents.enabled.filter((name: unknown): name is string => typeof name === 'string')
      : [];
    const preferred = typeof rawConfig.agents.default === 'string' ? rawConfig.agents.default : undefined;
    if (preferred || enabled.length) migration.agents = [...new Set([...(preferred ? [preferred] : []), ...enabled])];
  }
  if (userResources.skillInstall === undefined && (oldTeamResources.skillInstall === 'project' || oldTeamResources.skillInstall === 'shared')) {
    migration.skillInstall = oldTeamResources.skillInstall;
  }
  if (userResources.mcpMode === undefined && (oldTeamResources.mcpMode === 'gateway' || oldTeamResources.mcpMode === 'local')) {
    migration.mcpMode = oldTeamResources.mcpMode;
  }
  if (userResources.mcpTargets === undefined && Array.isArray(oldTeamResources.mcpTargets)) {
    migration.mcpTargets = oldTeamResources.mcpTargets;
  }
  if (Object.keys(migration).length) {
    const userPreview = await previewUserSettings(root, migration);
    const cleanedContent = removeLegacyFeatureSettings(userPreview.content);
    if (cleanedContent !== userPreview.baseline) {
      files.push({
        relative: '.spec/user.yaml',
        absolute: await projectPath(root, '.spec/user.yaml'),
        before: userPreview.baseline,
        content: cleanedContent,
      });
    }
  } else {
    const userFile = await projectPath(root, '.spec/user.yaml');
    const userText = await readOptional(userFile);
    if (userText !== null) {
      const cleanedContent = removeLegacyFeatureSettings(userText);
      if (cleanedContent !== userText) files.push({ relative: '.spec/user.yaml', absolute: userFile, before: userText, content: cleanedContent });
    }
  }

  const changes = files.filter(file => file.before !== file.content).map(file => ({
    file: file.relative,
    action: file.content === null ? 'delete' : file.before === null ? 'create' : 'overwrite',
  }));
  if (preview) return { preview: true, changes, preservedCustomFiles: '只更新启用流程及其引用的内置模板；补齐缺失模板，保留其他自定义文件，不删除流程或模板文件', cache: '将于应用更新后重建' };

  // 先校验所有目标仍与预览时一致，避免并发修改被覆盖。
  for (const file of files) {
    if (await readOptional(file.absolute) !== file.before) throw new Error(`${file.relative} 在升级期间发生变化；未继续写入，请重新运行 lm-spec upgrade --preview`);
  }
  for (const file of files) {
    if (file.before === file.content) continue;
    if (file.content === null) {
      await rm(file.absolute, { force: true });
      continue;
    }
    await mkdir(path.dirname(file.absolute), { recursive: true });
    await writeFile(file.absolute, file.content, 'utf8');
  }
  const cache = await refreshCache(root);
  return { preview: false, updated: changes.map(item => item.file), cache };
}
