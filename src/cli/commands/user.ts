import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentRun, taskAttempt, taskReworkCount, taskSession } from '../../controller/operations.js';
import { readLedger } from '../../storage/ledger/index.js';
import type { FlowNode, Ledger, Verdict } from '../../storage/ledger/types.js';
import { createAdapter, detectHost } from '../../adapters/index.js';
import { applyNodeResources, loadFlow, projectPath, readLayered, readYaml, validName, type PlainObject } from '../../project/config/index.js';
import { hasFlag, flagValue, parseArgs, requireValue, workspaceRoot, type ParsedArgs } from '../args.js';
import { deriveFlowView, mergePlan } from '../../controller/flow-state.js';
import { runOperation } from '../../runtime/client.js';
import { runtimeEndpoint } from '../../runtime/index.js';
import { classifyChange, createDesignContext, evidencePath, ledgerPath, loadProjectContext, nodeVariables, openDesign, expandPlaceholders, reworkPath, taskResultPath, today, type DesignContext } from '../../documents/design/context.js';
import { nodeOutputPaths, nodeOutputSpecs } from '../../nodes/outputs.js';
import { previewInit, applyInit, renderLmSpecSkillContent, type InitApplyResult, type InitPreview } from '../../project/init/index.js';
import { syncBidirectional } from '../../project/sync/bidirectional.js';
import { applyFeature, previewFeature, type FeaturePreview } from '../../documents/features/index.js';
import { listSharedSkills, projectSkillsRoot, sharedSkillsRoot } from '../../resources/skills/index.js';
import { probeResources } from '../../resources/probe.js';
import { type ResourceProbe } from '../../resources/types.js';
import { previewSkillInstall, applySkillInstall, type SkillInstallApplyResult, type SkillInstallPreview, type SkillInstallTarget } from '../../resources/skills/install.js';
import { loadCatalog } from '../../resources/catalog/index.js';
import { loadAgents, type AgentDefinition } from '../../resources/agents/index.js';
import { previewMcpConfig, expandMcpConfigTargets, applyMcpConfig, type McpAgent, type McpConfigPreview, type McpConfigApplyResult, type McpScope } from '../../mcp/config/index.js';
import { previewResourceConfig, applyResourceConfig, previewUserResources, applyUserResources, type ResourceConfigPreview } from '../../project/config/user-resources.js';
import { refreshCache, CONFIG_CACHE_PATH, FLOW_CACHE_DIR } from '../../project/config/cache.js';
import { upgradeProject } from '../../project/upgrade.js';
import { afterGitNexusInit, parseGitNexusChoice } from '../wizard/gitnexus.js';
import { initWizard } from '../wizard/init.js';
import { WizardCancel, runSteps, type WizardIO, type WizardStep } from '../wizard/engine.js';
import { createTextIO } from '../wizard/text.js';
import { createTuiIO } from '../wizard/tui.js';
import { applyClean, previewClean, type CleanPreview } from '../../project/clean/index.js';

import { output, readJsonFile, syncNodeStatuses, resolveDesign, requirePosition, nextTaskId, currentLedger, taskBrief } from '../shared.js';
import { commandSetup, requireVersionedUserLayer } from './project.js';
import { mcpDeclarations } from '../../mcp/config/declarations.js';
export async function commandUserConfig(root: string): Promise<void> {
  await requireVersionedUserLayer(root);
  const tui = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const io: WizardIO & { close(): void } = tui ? createTuiIO(root, { stepIndex: 1, stepTotal: 1, title: '' }) : createTextIO();
  io.log(tui
    ? 'lm-spec config user：保存技能与 MCP 写入位置；Esc 取消。'
    : 'lm-spec config user：按顺序回答；输入 back 回上一步、goto <编号> 跳转、steps 查看进度。');
  const registry = await loadAgents(root);
  // 默认值取合并配置：user.yaml 个人层覆盖 config.yaml 团队默认（换机器 clone 后团队目标仍在）。
  const saved = await readLayered(root)
    .then(result => {
      const resources = (result.config.resources ?? {}) as PlainObject;
      return {
        mcpTargets: Array.isArray(resources.mcpTargets) ? resources.mcpTargets as { agent: McpAgent; scope: McpScope; profile?: string }[] : [],
        ...(resources.skillInstall === 'project' || resources.skillInstall === 'shared' ? { skillInstall: resources.skillInstall } : {}),
        ...(resources.mcpMode === 'gateway' || resources.mcpMode === 'local' ? { mcpMode: resources.mcpMode } : {}),
      };
    })
    .catch(() => ({ mcpTargets: [] as { agent: McpAgent; scope: McpScope; profile?: string }[] }));

  const steps: WizardStep[] = [
    {
      id: 'reuse', title: '沿用配置', active: () => true,
      ask: async () => {
        const merged = await readLayered(root).then(result => result.config).catch(() => null);
        const summary = merged
          ? `技能 ${(merged.resources?.skills as string[] | undefined)?.join('、') || '无'}；MCP ${(merged.resources?.mcps as string[] | undefined)?.join('、') || '无'}`
          : '当前没有可用合并配置';
        io.log(`当前合并配置：${summary}`);
        return { reuse: await io.choose('是否直接沿用当前 config 的技能与 MCP 配置', [
          { value: 'yes', label: '直接沿用，只保存 skillInstall 与 mcpTargets' },
          { value: 'no', label: '不沿用，继续走 init 的技能与 MCP 流程并写入 user.yaml' },
        ]) };
      },
    },
    {
      id: 'agents', title: 'Agent 工具', active: () => true,
      ask: async () => {
        const options = Object.values(registry.agents).map((item: AgentDefinition) => item.id);
        const defaults = options.filter(item => saved.mcpTargets.some(target => target.agent === item));
        return { agents: await io.multi('选择用于保存 MCP 写入位置的 Agent 工具', options, defaults) };
      },
    },
    {
      id: 'skillInstall', title: '技能安装位置', active: () => true,
      ask: async (_io, state) => {
        // 默认值取合并配置：个人层优先，其次 config.yaml 团队默认（换机器 clone 后仍在）。
        const mergedSkill = await readLayered(root)
          .then(result => (result.config.resources as PlainObject | undefined)?.skillInstall)
          .catch(() => undefined);
        const savedSkill = (saved as { skillInstall?: string }).skillInstall ?? (mergedSkill === 'shared' || mergedSkill === 'project' ? mergedSkill : undefined);
        const ordered = savedSkill === 'shared'
          ? [{ value: 'shared', label: '安装到公共 .agents/skills' }, { value: 'project', label: '安装到项目 .agents/skills' }]
          : [{ value: 'project', label: '安装到项目 .agents/skills' }, { value: 'shared', label: '安装到公共 .agents/skills' }];
        return { skillInstall: await io.choose('选择技能安装位置', ordered) as SkillInstallTarget };
      },
    },
    {
      id: 'mcpMode', title: 'MCP 接入方式', active: () => true,
      ask: async () => {
        const savedMode = (saved as { mcpMode?: string }).mcpMode ?? 'local';
        const options = [
          { value: 'local', label: '本地配置：逐个 MCP 写入宿主配置（现有方式）' },
          { value: 'gateway', label: '聚合网关：宿主只配一条 lm-spec 服务，工具经网关取得' },
        ].sort((left, right) => (left.value === savedMode ? -1 : right.value === savedMode ? 1 : 0));
        return { mcpMode: await io.choose('MCP 如何接入宿主', options) };
      },
    },
    {
      id: 'agentTargets', title: 'MCP 配置位置', active: state => Array.isArray(state.values.agents) && (state.values.agents as string[]).length > 0,
      ask: async (_io, state) => {
        const selections = state.values.agents as string[];
        const targets: { agent: McpAgent; scope: McpScope; profile?: string }[] = [];
        for (const agentId of selections) {
          const definition = registry.agents[agentId];
          if (!definition) continue;
          const savedTarget = saved.mcpTargets.find(target => target.agent === agentId);
          const scopes = [
            ...(definition.project ? [{ value: 'project', label: `${definition.display} 项目配置` }] : []),
            ...(definition.shared ? [{ value: 'shared', label: `${definition.display} 用户配置` }] : []),
          ].sort((left, right) => (left.value === savedTarget?.scope ? -1 : right.value === savedTarget?.scope ? 1 : 0));
          if (!scopes.length) { io.log(`${definition.display} 没有可用的 MCP 配置位置，请检查 agents.yaml。`); continue; }
          const scope = await io.choose(`选择 ${definition.display} 的 MCP 配置位置`, scopes) as McpScope;
          const template = scope === 'project' ? definition.project : definition.shared;
          let profile: string | undefined;
          if (template?.includes('{profile}')) {
            profile = await io.input(`${definition.display} profile`, savedTarget?.profile ?? definition.defaultProfile);
          }
          targets.push({ agent: agentId, scope, ...(profile ? { profile } : {}) });
        }
        return { targets: targets.length ? targets : saved.mcpTargets };
      },
    },
    {
      id: 'previewSelection', title: '接入资源', active: state => state.values.reuse === 'no',
      ask: async (_io, state) => {
        const context = await loadProjectContext(root);
        const catalog = await loadCatalog(root);
        const declaredSkills = new Set<string>();
        const declaredMcps = new Set<string>();
        for (const flowName of context.config.flows.enabled) {
          for (const node of context.flows[flowName].nodes) {
            for (const skill of node.prerequisites?.skills ?? []) if (typeof skill === 'string' && skill) declaredSkills.add(skill);
            for (const mcp of mcpDeclarations(node)) declaredMcps.add(mcp.server);
          }
        }
        // 与 init 向导同口径：只列流程推荐 + 清单顶层技能，嵌套子技能随父技能安装。
        const topLevelSkills = Object.values(catalog.skills).filter(entry => !entry.path.includes('/')).map(entry => entry.name);
        const options = [...new Set([...declaredSkills, ...topLevelSkills])];
        const mcpOptions = [...new Set([...declaredMcps, ...Object.keys(catalog.mcps)])];
        return {
          skills: await io.multi('选择要接入的技能', options, [...declaredSkills]),
          mcps: await io.multi('选择要接入的 MCP', mcpOptions, [...declaredMcps]),
        };
      },
    },
    {
      id: 'confirm', title: '预览确认', active: () => true,
      ask: async (_io, state) => {
        const basePreview: ResourceConfigPreview = await previewResourceConfig(root, registry.agents, {
          skillInstall: state.values.skillInstall as SkillInstallTarget,
          mcpTargets: state.values.targets as { agent: McpAgent; scope: McpScope; profile?: string }[],
          mcpMode: (state.values.mcpMode as 'gateway' | 'local') ?? 'local',
        });
        const resourcePreview = state.values.reuse === 'no'
          ? await previewUserResources(root, { skills: state.values.skills as string[], mcps: state.values.mcps as string[] })
          : null;
        const preview = resourcePreview
          ? { ...resourcePreview, config: basePreview.config, selectedResources: { ...resourcePreview.selectedResources, mcpTargets: basePreview.config.mcpTargets } }
          : basePreview;
        io.log('\nconfig user 预览（不安装技能、不写宿主配置）：');
        io.log(JSON.stringify({ file: preview.path, skillInstall: basePreview.config.skillInstall, mcpMode: basePreview.config.mcpMode, mcpTargets: basePreview.config.mcpTargets, selectedResources: resourcePreview?.selectedResources ?? null, changes: preview.changes, warnings: preview.warnings }, null, 2));
        return { preview, confirmed: await io.confirm('是否保存资源写入位置') };
      },
    },
  ];

  try {
    const state = await runSteps(steps, io);
    if (state.values.confirmed !== true) { io.log('已取消保存；资源写入位置保持不变。'); return; }
    const chosenPreview = state.values.preview as ResourceConfigPreview;
    const result = chosenPreview.selectedResources.skills !== null || chosenPreview.selectedResources.mcps !== null
      ? await applyUserResources(root, chosenPreview)
      : await applyResourceConfig(root, chosenPreview);
    const basePreview: ResourceConfigPreview = await previewResourceConfig(root, registry.agents, {
      skillInstall: chosenPreview.config.skillInstall,
      mcpTargets: chosenPreview.config.mcpTargets,
      mcpMode: chosenPreview.config.mcpMode,
    });
    await applyResourceConfig(root, basePreview);
    if (state.values.reuse === 'no') {
      await commandSetup(root, { positional: [], flags: {} } as ParsedArgs, {
        skills: state.values.skills as string[],
        mcps: state.values.mcps as string[],
      });
    } else {
      const cache = await refreshCache(root, { cacheFlow: await loadProjectContext(root).then(context => context.config.flows.default) });
      output({ message: '资源写入位置已保存', ...result, skillInstall: state.values.skillInstall as SkillInstallTarget, mcpTargets: state.values.targets, cache });
    }
  } catch (error) {
    if (error instanceof WizardCancel) { io.log('已取消保存；资源写入位置保持不变。'); return; }
    throw error;
  } finally {
    io.close();
  }
}

/** update 先同步流程索引，再按生效配置补齐资源；预览不写盘。 */
export async function commandUpdate(root: string, parsed: ParsedArgs, scope: 'all' | 'user' | 'template' | 'config' = 'all'): Promise<void> {
  const previewOnly = hasFlag(parsed.flags, 'preview');
  if (scope !== 'user') {
    const result = await syncBidirectional(root, scope === 'config' ? 'config' : 'template', { flow: flagValue(parsed.flags, 'flow'), preview: previewOnly });
    if (previewOnly || scope !== 'all') output({ message: previewOnly ? '流程资源同步预览' : '流程资源已同步', ...result });
  }
  if (scope !== 'template' && scope !== 'config') await commandSetup(root, parsed);
  else if (!previewOnly) output({ message: '缓存已重建', ...await refreshCache(root) });
}

/** 将当前 CLI 随包的默认配置、流程和模板同步到项目并刷新缓存。 */
export async function commandUpgrade(root: string, parsed: ParsedArgs): Promise<void> {
  output(await upgradeProject(root, hasFlag(parsed.flags, 'preview')));
}

