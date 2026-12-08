import { loadCatalog } from '../resources/catalog.js';
import { listFlowTemplates, readLayered, type PlainObject } from '../config/index.js';
import { collectFlowResources } from '../sync/index.js';
import { previewInit, type InitPreview, type InitSelectionInput } from '../init/index.js';
import { setupInitResources, type AgentTarget } from './init-resource-setup.js';
import type { SkillInstallTarget } from '../resources/install.js';
import { loadAgents, vscodeProfiles, type AgentDefinition } from '../resources/agents.js';
import { WizardCancel, runSteps, type WizardIO, type WizardStep } from './wizard-engine.js';
import { createTextIO } from './wizard-text.js';
import { createTuiIO } from './wizard-tui.js';

async function projectVariables(root: string): Promise<PlainObject> {
  // 走分层生效视图：个人层对 variables 的覆盖同样参与向导推荐与流程资源汇总。
  let config: PlainObject;
  try { config = (await readLayered(root)).config; } catch { return {}; }
  const value: unknown = config.variables ?? {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('生效配置的 variables 必须是对象');
  return value as PlainObject;
}

/**
 * 交互式初始化向导：把提问拆成有序步骤，由引擎驱动，支持 ←/→ 或 back/goto 回退。
 * TTY 用自绘单屏导航器，非 TTY 用文本行输入（提问顺序与标签保持不变）。
 * 资源安装与 MCP 配置为提交型步骤，执行后不可回退到它之前的步骤。
 */
export async function initWizard(root: string): Promise<InitPreview | null> {
  const tui = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const io: WizardIO & { close(): void } = tui
    ? createTuiIO(root, { stepIndex: 1, stepTotal: 1, title: '' })
    : createTextIO();
  io.log(tui
    ? 'lm-spec 初始化：← 上一步，→/Enter 下一步，↑↓ 选择，Esc 取消。'
    : 'lm-spec 初始化：按顺序回答；输入 back 回上一步、goto <编号> 跳转、steps 查看进度。');

  const registry = await loadAgents(root);
  const agentOptions = Object.values(registry.agents);
  const catalog = await loadCatalog(root);
  // 流程候选动态发现：包内 assets/flows + 项目 .spec/flows，不写死模板名单。
  const flowTemplates = await listFlowTemplates(root);
  if (!flowTemplates.length) throw new Error('没有可用的流程模板（assets/flows 与 .spec/flows 均为空）');
  // 已保存的资源位置只作为推荐值：合并配置（user.yaml 覆盖 config.yaml 团队默认）；init 仍会重新提问。
  const savedResources = await readLayered(root)
    .then(result => {
      const resources = (result.config.resources ?? {}) as PlainObject;
      return {
        mcpTargets: Array.isArray(resources.mcpTargets) ? resources.mcpTargets as { agent: string; scope: 'project' | 'shared'; profile?: string }[] : [],
        ...(resources.skillInstall === 'project' || resources.skillInstall === 'shared' ? { skillInstall: resources.skillInstall } : {}),
      };
    })
    .catch(() => ({ mcpTargets: [] as { agent: string; scope: 'project' | 'shared'; profile?: string }[] }));
  // 步骤间共享的派生数据：流程变化时由 featuresMode 步骤重算推荐资源，回退后自动更新。
  const derived: { flows?: string[]; defaultFlow?: string; skillOptions?: string[]; mcpOptions?: string[]; recommendedSkills?: string[]; recommendedMcps?: string[]; copilotProfile?: string; agentTargets?: AgentTarget[] } = {};

  const steps: WizardStep[] = [
    {
      id: 'agents', title: 'Agent 工具', active: () => agentOptions.length > 0,
      ask: async () => {
        const options = agentOptions.map((item: AgentDefinition) => item.id);
        const defaults = options.filter(item => savedResources.mcpTargets.some(target => target.agent === item));
        const selectedAgents = await io.multi('选择用于配置技能与 MCP 的 Agent 工具', options, defaults);
        if (!selectedAgents.length) io.log('未选择 Agent 工具；后续可为技能统一选安装位置，MCP 只登记名称，不写入配置。');
        derived.agentTargets = [];
        return { agentSelections: selectedAgents };
      },
    },
    {
      id: 'flow', title: '流程模板', active: () => true,
      ask: async () => {
        const names = flowTemplates.map(item => item.name);
        // 默认优先 standard（通用），没有则取第一个；与旧向导默认行为一致。
        const preferred = names.includes('standard') ? 'standard' : names[0];
        const chosen = await io.multi('选择流程模板（可多选）', names, [preferred]);
        return { flows: chosen.length ? chosen : [preferred] };
      },
    },
    {
      id: 'defaultFlow', title: '默认流程', active: state => Array.isArray(state.values.flows) && (state.values.flows as string[]).length > 1,
      ask: async (_io, state) => {
        const chosen = state.values.flows as string[];
        return { defaultFlowChoice: await io.choose('选择默认流程', chosen.map(name => ({ value: name, label: flowTemplates.find(item => item.name === name)?.title ?? name }))) };
      },
    },
    {
      id: 'featuresMode', title: '功能说明模式', active: () => true,
      ask: async (_io, state) => {
        // 每次进入本步都按当前流程重算派生数据，保证回退改流程后推荐项随之更新。
        const flows = (state.values.flows as string[] | undefined)?.length ? state.values.flows as string[] : [flowTemplates[0].name];
        derived.flows = flows;
        derived.defaultFlow = flows.length > 1 ? String(state.values.defaultFlowChoice) : flows[0];
        const scan = await collectFlowResources(root, flows, await projectVariables(root));
        const recommendedSkills = new Set<string>();
        const recommendedMcps = new Set<string>();
        for (const entry of Object.values(scan.flowResources)) {
          for (const node of Object.values(entry.nodes)) {
            node.skills.forEach(name => recommendedSkills.add(name));
            node.mcp.forEach(name => recommendedMcps.add(name));
          }
        }
        // 候选列表只取流程推荐 + 清单顶层技能，不扫本地目录；
        // 嵌套子技能（如 gitnexus/gitnexus-cli）随父技能目录一起安装，不单独列出。
        // 项目本地技能仍可手动输入名称接入，存在性由后续探测判定。
        const topLevelSkills = Object.values(catalog.skills).filter(entry => !entry.path.includes('/')).map(entry => entry.name);
        // 候选完全随所选流程动态生成：流程声明的推荐项在前，清单其余资源作为可选项补充；
        // 未选任何流程时不预置推荐。清单外的本地资源仍可手动输入名称接入。
        derived.skillOptions = [...new Set([...recommendedSkills, ...topLevelSkills])];
        derived.mcpOptions = [...new Set([...recommendedMcps, ...Object.keys(catalog.mcps)])];
        derived.recommendedSkills = [...recommendedSkills];
        derived.recommendedMcps = [...recommendedMcps];
        io.log('\n推荐项对应流程已有声明；额外选择的资源会登记到项目，但不会自动分配到流程节点。');
        return { featuresMode: await io.choose('功能说明按什么组织', [
          { value: 'module', label: '按模块或能力划分' },
          { value: 'page', label: '按页面划分' },
        ]) };
      },
    },
    {
      id: 'docsRoot', title: '文档根目录', active: () => true,
      ask: async () => ({ docsRoot: await io.input('项目文档根目录', 'docs') }),
    },
    {
      id: 'pageSourceRoot', title: '页面源码根目录', active: state => state.values.featuresMode === 'page',
      ask: async () => ({ pageSourceRoot: await io.input('页面源码根目录', 'src/pages') }),
    },
    {
      id: 'agentsMd', title: 'AGENTS.md', active: () => true,
      ask: async () => ({ agentsMd: await io.choose('是否注入 AGENTS.md 指引', [
        { value: 'inject', label: '注入 lm-spec 指引；不存在时创建' },
        { value: 'skip', label: '不注入，项目约定由宿主或人工准备' },
      ]) }),
    },
    {
      id: 'skillInstall', title: '技能安装位置', active: () => true,
      ask: async () => {
        const options = (savedResources as { skillInstall?: string }).skillInstall === 'shared'
          ? [{ value: 'shared', label: '安装到公共 .agents/skills' }, { value: 'project', label: '安装到项目 .agents/skills' }]
          : [{ value: 'project', label: '安装到项目 .agents/skills' }, { value: 'shared', label: '安装到公共 .agents/skills' }];
        return { skillTarget: await io.choose('选择技能安装位置', options) as SkillInstallTarget };
      },
    },
    {
      id: 'skills', title: '选择技能', active: () => true,
      ask: async () => ({ skills: await io.multi('选择要接入的技能', derived.skillOptions ?? [], derived.recommendedSkills ?? []) }),
    },
    {
      id: 'agentTargets', title: 'MCP 配置位置', active: state => Array.isArray(state.values.agentSelections) && (state.values.agentSelections as string[]).length > 0,
      ask: async (_io, state) => {
        const agentSelections = state.values.agentSelections as string[];
        const targets: AgentTarget[] = [];
        let copilotProfile: string | undefined;
        for (const agentId of agentSelections) {
          const definition = registry.agents[agentId];
          if (!definition) continue;
          const savedTarget = savedResources.mcpTargets.find(target => target.agent === agentId);
          const scopes = [
            ...(definition.project ? [{ value: 'project', label: `${definition.display} 项目配置` }] : []),
            ...(definition.shared ? [{ value: 'shared', label: `${definition.display} 用户配置` }] : []),
          ].sort((left, right) => (left.value === savedTarget?.scope ? -1 : right.value === savedTarget?.scope ? 1 : 0));
          if (!scopes.length) { io.log(`${definition.display} 没有可用的 MCP 配置位置，请检查 agents.yaml。`); continue; }
          const scope = await io.choose(`选择 ${definition.display} 的 MCP 配置位置`, scopes);
          if (scope !== 'project' && scope !== 'shared') throw new Error(`未知 MCP 配置位置：${scope}`);
          const template = scope === 'project' ? definition.project : definition.shared;
          let profile: string | undefined;
          if (scope === 'shared' && agentId === 'copilot') {
            const profiles = await vscodeProfiles(root);
            profile = profiles.length > 1
              ? await io.choose('选择 Copilot 的 VS Code profile', profiles.map(item => ({ value: item.id, label: item.display })))
              : profiles[0]?.id;
            copilotProfile = profile;
          } else if (template?.includes('{profile}')) {
            profile = await io.input(`${definition.display} profile`, savedTarget?.profile ?? definition.defaultProfile);
          }
          targets.push({ agent: agentId, scope, ...(profile ? { profile } : {}) });
        }
        if (!targets.length && agentSelections.length) io.log('选中的 Agent 工具没有可用 MCP 配置位置；MCP 只登记名称，不写入配置。');
        derived.agentTargets = targets;
        derived.copilotProfile = copilotProfile;
        return {};
      },
    },
    {
      id: 'mcps', title: '选择 MCP', active: () => true,
      ask: async () => ({ mcps: await io.multi('选择要接入的 MCP', derived.mcpOptions ?? [], derived.recommendedMcps ?? []) }),
    },
    {
      id: 'mcpMode', title: 'MCP 接入方式', active: () => true,
      ask: async () => ({ mcpMode: await io.choose('MCP 如何接入宿主', [
        { value: 'local', label: '本地配置：逐个 MCP 写入宿主配置（现有方式）' },
        { value: 'gateway', label: '聚合网关：宿主只配一条 lm-spec 服务，工具经网关取得（凭据用 credentials login 管理）' },
      ]) }),
    },
    {
      id: 'setupResources', title: '安装资源', active: () => true, commit: true,
      ask: async (_io, state) => {
        io.log('\n接下来可单独确认安装技能或配置 MCP；这些操作确认后会立即生效，之后取消项目初始化不会回滚它们。');
        await setupInitResources(root, {
          skills: state.values.skills as string[],
          mcps: state.values.mcps as string[],
          copilotProfile: derived.copilotProfile,
          agentTargets: derived.agentTargets ?? [],
          skillTarget: state.values.skillTarget as SkillInstallTarget,
          mcpMode: (state.values.mcpMode as 'gateway' | 'local') ?? 'local',
        }, io);
        return {};
      },
    },
    {
      id: 'preview', title: '预览确认', active: () => true,
      ask: async (_io, state) => {
        const selection: InitSelectionInput = {
          flows: derived.flows ?? ['standard'],
          defaultFlow: derived.defaultFlow ?? 'standard',
          skills: state.values.skills as string[],
          mcps: state.values.mcps as string[],
          featuresMode: state.values.featuresMode as 'page' | 'module',
          docsRoot: state.values.docsRoot as string,
          pageSourceRoot: state.values.pageSourceRoot as string | undefined,
          agentsMd: (state.values.agentsMd as 'inject' | 'skip') ?? 'inject', templates: 'copy',
          skillInstall: 'skip',
          selectedResources: { skills: state.values.skills as string[], mcps: state.values.mcps as string[] },
          copilotProfile: derived.copilotProfile,
          mcpMode: (state.values.mcpMode as 'gateway' | 'local') ?? 'local',
          // 向导确认的宿主目标作为团队默认写入 config.yaml，换机器后 mcp config / setup 直接可用。
          ...(derived.agentTargets?.length ? { mcpTargets: derived.agentTargets } : {}),
        };
        const preview = await previewInit(root, selection);
        io.log('\n初始化预览（config.yaml 会被重写，其余已有文件不覆盖）：');
        io.log(JSON.stringify({ selection: preview.selection, files: preview.files.map(({ path: p, action }) => ({ path: p, action })), directories: preview.directories, removed: preview.removed, actions: preview.actions, warnings: preview.warnings }, null, 2));
        return { preview, confirmed: await io.confirm('是否确认初始化项目') };
      },
    },
  ];

  try {
    const state = await runSteps(steps, io);
    if (state.values.confirmed !== true) {
      io.log('已取消项目初始化；已单独确认的资源安装或配置不受影响。');
      return null;
    }
    return state.values.preview as InitPreview;
  } catch (error) {
    if (error instanceof WizardCancel) { io.log('已取消项目初始化；已单独确认的资源安装或配置不受影响。'); return null; }
    throw error;
  } finally {
    io.close();
  }
}
