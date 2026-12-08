import { createInterface } from 'node:readline';
import { readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { loadCatalog } from '../resources/catalog.js';
import { projectSkillsRoot, sharedSkillsRoot } from '../resources/index.js';
import { projectPath, readYaml, validName, type PlainObject } from '../config/index.js';
import { collectFlowResources } from '../sync/index.js';
import { previewInit, type InitPreview, type InitSelectionInput } from '../init/index.js';
import { setupInitResources, type AgentTarget } from './init-resource-setup.js';
import { loadAgents, vscodeProfiles, type AgentDefinition } from '../resources/agents.js';

type Option = { value: string; label: string };

async function projectVariables(root: string): Promise<PlainObject> {
  const file = await projectPath(root, '.spec/config.yaml');
  try { await readFile(file); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw error;
  }
  let config: PlainObject;
  try { config = await readYaml(file); } catch { return {}; }
  const value: unknown = config.variables ?? {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('.spec/config.yaml 的 variables 必须是对象');
  return value as PlainObject;
}

async function availableSkills(root: string): Promise<string[]> {
  const found = new Set<string>();
  for (const base of [projectSkillsRoot(root), sharedSkillsRoot()]) {
    const entries = await readdir(base, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      try {
        validName(entry.name, '技能名称');
        if ((await stat(path.join(base, entry.name, 'SKILL.md'))).isFile()) found.add(entry.name);
      } catch { /* 无法读取或没有 SKILL.md 的目录不列入 */ }
    }
  }
  return [...found].sort();
}

/** The same interface works with a terminal or with line-by-line scripted input. */
export async function initWizard(root: string): Promise<InitPreview | null> {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const log = (message: string): void => { process.stdout.write(`${message}\n`); };
  const input = async (prompt: string, defaultValue?: string): Promise<string> => {
    process.stdout.write(`${prompt}${defaultValue === undefined ? '' : ` [${defaultValue}]`}：`);
    const next = await iterator.next();
    if (next.done) throw new Error('输入已结束，初始化未确认');
    return next.value.trim() || defaultValue || '';
  };
  const choose = async (prompt: string, options: Option[]): Promise<string> => {
    log(`\n${prompt}`);
    options.forEach((option, index) => log(`  ${index + 1}. ${option.label} (${option.value})`));
    while (true) {
      const choice = await input('请输入编号或名称', options[0].value);
      const found = options.find((item, index) => item.value === choice || String(index + 1) === choice);
      if (found) return found.value;
      log('输入无效，请重新选择。');
    }
  };
  const confirm = async (prompt: string): Promise<boolean> => {
    while (true) {
      const answer = (await input(`${prompt} (yes/no)`, 'no')).toLowerCase();
      if (['yes', 'y', '是'].includes(answer)) return true;
      if (['no', 'n', '否'].includes(answer)) return false;
      log('请输入 yes 或 no。');
    }
  };
  const multi = async (label: string, options: string[], defaults: string[]): Promise<string[]> => {
    log(`\n${label}（输入编号或名称，多个用逗号分隔；可输入清单外的名称，后续检测；all 全选，none 不选择；回车使用推荐项）`);
    options.forEach((name, index) => log(`  ${index + 1}. ${name}${defaults.includes(name) ? ' [推荐]' : ''}`));
    while (true) {
      const answer = await input('选择');
      if (!answer) return defaults;
      if (answer.toLowerCase() === 'none') return [];
      if (answer.toLowerCase() === 'all') return options;
      const selected: string[] = [];
      let valid = true;
      for (const item of answer.split(/[,，]/).map(value => value.trim()).filter(Boolean)) {
        const name = /^\d+$/.test(item) ? options[Number(item) - 1] : item;
        if (!name) { valid = false; break; }
        try { validName(name, '资源名称'); } catch { valid = false; break; }
        if (!selected.includes(name)) selected.push(name);
      }
      if (valid) return selected;
      log('包含未知资源，请重新选择。');
    }
  };

  try {
    log('lm-spec 初始化：先选择流程，再选择需要接入的技能与 MCP。');
    const flow = await choose('选择流程模板', [
      { value: 'standard', label: '通用开发' },
      { value: 'front-end', label: '前端开发' },
      { value: 'both', label: '同时启用通用开发与页面开发' },
    ]);
    const flows = flow === 'both' ? ['standard', 'front-end'] : [flow];
    const defaultFlow = flow === 'both' ? await choose('选择默认流程', [
      { value: 'standard', label: '通用开发' },
      { value: 'front-end', label: '前端开发' },
    ]) : flow;
    const catalog = await loadCatalog(root);
    const scan = await collectFlowResources(root, flows, await projectVariables(root));
    const recommendedSkills = new Set<string>();
    const recommendedMcps = new Set<string>();
    for (const entry of Object.values(scan.flowResources)) {
      for (const node of Object.values(entry.nodes)) {
        node.skills.forEach(name => recommendedSkills.add(name));
        node.mcp.forEach(name => recommendedMcps.add(name));
      }
    }
    // 只展示流程已声明的推荐技能和本地已有的技能；不把整个目录清单倾泻给用户。
    const localSkills = await availableSkills(root);
    const skillOptions = [...new Set([...recommendedSkills, ...localSkills])];
    const mcpOptions = [...new Set([...recommendedMcps, ...Object.keys(catalog.mcps)])];
    log('\n推荐项对应流程已有声明；额外选择的资源会登记到项目，但不会自动分配到流程节点。');
    const skills = await multi('选择要接入的技能', skillOptions, [...recommendedSkills]);
    const mcps = await multi('选择要接入的 MCP', mcpOptions, [...recommendedMcps]);
    const featuresMode = await choose('功能说明按什么组织', [
      { value: 'module', label: '按模块或能力划分' },
      { value: 'page', label: '按页面划分' },
    ]);
    const docsRoot = await input('项目文档根目录', 'docs');
    const pageSourceRoot = featuresMode === 'page' ? await input('页面源码根目录', 'src/pages') : undefined;
    const agentsMd = await choose('如何处理 AGENTS.md', [
      { value: 'use-existing', label: '沿用现有文件' },
      { value: 'inject', label: '注入 lm-spec 流程指引' },
      { value: 'create', label: '不存在时创建' },
      { value: 'skip', label: '跳过' },
    ]);
    const templates = await choose('如何使用内置文档模板', [
      { value: 'copy', label: '复制缺失模板供项目定制' },
      { value: 'skip', label: '直接使用内置模板' },
    ]);

    const registry = await loadAgents(root);
    const agentTargets: AgentTarget[] = [];
    let copilotProfile: string | undefined;
    if (mcps.length) {
      const agentOptions = Object.values(registry.agents);
      if (agentOptions.length) {
        const selectedAgents = await multi('选择要配置 MCP 的 Agent 工具', agentOptions.map((item: AgentDefinition) => item.id), []);
        for (const agentId of selectedAgents) {
          const definition = registry.agents[agentId];
          if (!definition) continue;
          const scopes = [
            ...(definition.project ? [{ value: 'project', label: `${definition.display} 项目配置` }] : []),
            ...(definition.shared ? [{ value: 'shared', label: `${definition.display} 用户配置` }] : []),
          ];
          if (!scopes.length) { log(`${definition.display} 没有可用的 MCP 配置位置，请检查 agents.yaml。`); continue; }
          const scope = await choose(`选择 ${definition.display} 的 MCP 配置位置`, scopes);
          if (scope !== 'project' && scope !== 'shared') throw new Error(`未知 MCP 配置位置：${scope}`);
          const template = scope === 'project' ? definition.project : definition.shared;
          let profile: string | undefined;
          if (scope === 'shared' && agentId === 'copilot') {
            const profiles = await vscodeProfiles(root);
            profile = profiles.length > 1
              ? await choose('选择 Copilot 的 VS Code profile', profiles.map(item => ({ value: item.id, label: item.display })))
              : profiles[0]?.id;
            copilotProfile = profile;
          } else if (template?.includes('{profile}')) {
            profile = await input(`${definition.display} profile`, definition.defaultProfile);
          }
          agentTargets.push({ agent: agentId, scope, ...(profile ? { profile } : {}) });
        }
        if (!agentTargets.length) log('未选择可配置的 Agent 工具，跳过 MCP 配置写入。');
      }
    }

    // Resource installation and MCP configuration each require their own explicit consent.
    log('\n接下来可单独确认安装技能或配置 MCP；这些操作确认后会立即生效，之后取消项目初始化不会回滚它们。');
    await setupInitResources(root, { skills, mcps, copilotProfile, agentTargets }, { choose, confirm, log, input });
    const selection: InitSelectionInput = {
      flows, defaultFlow, skills, mcps, featuresMode, docsRoot, pageSourceRoot,
      agentsMd, templates,
      skillInstall: 'skip', selectedResources: { skills, mcps }, copilotProfile,
    };
    const preview = await previewInit(root, selection);
    log('\n初始化预览（已有文件不覆盖）：');
    log(JSON.stringify({ selection: preview.selection, files: preview.files.map(({ path, action }) => ({ path, action })), directories: preview.directories, removed: preview.removed, actions: preview.actions, warnings: preview.warnings }, null, 2));
    if (!(await confirm('是否确认初始化项目'))) {
      log('已取消项目初始化；已单独确认的资源安装或配置不受影响。');
      return null;
    }
    return preview;
  } finally {
    lines.close();
  }
}
