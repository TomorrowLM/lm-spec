import { compileProtocol } from './protocol.js';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import type { PlainObject, FlowDefinition } from './index.js';
import { isPlain } from './merge.js';
import { resourceInputs } from './resource-inputs.js';
import { object, validName, projectPath, readYaml, packageRoot } from './common.js';

export function resolveVariables<T>(value: T, projectVars: PlainObject = {}, flowVars: PlainObject = {}, configTree?: PlainObject): T {
  const resolve = (item: any): any => {
    if (typeof item === 'string') return item.replace(/\{(project|flow|output|resources|agents|templates)((?:\.[a-zA-Z_][\w-]*)+)\}/g, (match, scope: string, rest: string) => {
      const keys = rest.slice(1).split('.');
      // {output.*} 等直接按合并配置树取值——整个 YAML 就是变量空间，无需预注册。
      if (scope !== 'project' && scope !== 'flow') {
        if (!configTree) return match;
        let cursor: any = configTree;
        for (const key of [scope, ...keys]) {
          if (!isPlain(cursor) || !(key in cursor)) throw new Error(`配置路径不存在: ${scope}${rest}`);
          cursor = cursor[key];
        }
        if (typeof cursor !== 'string' && typeof cursor !== 'number') throw new Error(`配置值不是标量: ${scope}${rest}`);
        return String(cursor);
      }
      if (keys.length !== 1) throw new Error(`变量只支持一层: ${scope}${rest}`);
      const variables = scope === 'project' ? projectVars : flowVars;
      const found = variables[keys[0]];
      if (typeof found !== 'string') throw new Error(`变量未定义或不是字符串: ${scope}.${keys[0]}`);
      if (/\{(?:project|flow)\./.test(found)) throw new Error(`暂不支持嵌套变量: ${scope}.${keys[0]}`);
      return found;
    });
    if (Array.isArray(item)) return item.map(resolve);
    if (item && typeof item === 'object') return Object.fromEntries(Object.entries(item).map(([key, nested]) => [key, resolve(nested)]));
    return item;
  };
  return resolve(value) as T;
}

export async function loadFlow(root: string, name: string, projectVars: PlainObject = {}, configTree?: PlainObject): Promise<FlowDefinition> {
  validName(name, '流程名称');
  const override = await projectPath(root, `.spec/flows/${name}.yaml`);
  let raw: PlainObject;
  try { await readFile(override); raw = await readYaml(override); }
  catch (error: any) {
    if (error?.code !== 'ENOENT') throw error;
     raw = await readYaml(path.join(packageRoot, 'assets', 'flows', `${name}.yaml`));
  }
  if (raw.name !== name || !Array.isArray(raw.nodes)) throw new Error(`流程 ${name} 的名称或节点列表无效`);
  // 整个合并配置 YAML 就是变量空间：{output.guide.dir} 等路径直接取值；
  // {project.*} 读项目 variables，{flow.*} 读本流程 variables（先按配置树解析）。
  const flowVars = resolveVariables(object(raw.variables ?? {}, '流程变量'), projectVars, {}, configTree);
  const flow = resolveVariables(raw, projectVars, flowVars, configTree) as FlowDefinition;
  // variables 块替换为解析后的值，缓存与下游读到的都是实际路径。
  (flow as PlainObject).variables = flowVars;
  compileProtocol(flow, configTree);
  flow.nodes = flow.nodes.map(candidate => {
    const node = object(candidate, '流程节点');
    const execution = node.execution === undefined ? {} : object(node.execution, `节点 ${node.id ?? '?'} execution`);
    if (node.type === 'subagent') {
      node.type = 'agent';
      if (execution.mode !== undefined && execution.mode !== 'subagent') throw new Error(`旧节点 ${node.id} 的 type: subagent 与 execution.mode 冲突`);
      execution.mode = 'subagent';
    }
    if (node.parallelGroup !== undefined) {
      const group = node.parallelGroup;
      if (typeof group !== 'string' || !group.trim()) throw new Error(`节点 ${node.id} 的旧 parallelGroup 必须是非空字符串`);
      if (execution.parallel !== undefined && execution.parallel !== true) throw new Error(`节点 ${node.id} 的 parallelGroup 与 execution.parallel 冲突`);
      if (execution.group !== undefined && execution.group !== group) throw new Error(`节点 ${node.id} 的 parallelGroup 与 execution.group 冲突`);
      node.type = 'agent';
      execution.mode = 'subagent';
      execution.parallel = true;
      execution.group = group;
      delete node.parallelGroup;
    }
    if (Object.keys(execution).length) node.execution = execution;
    return node;
  });
  const nodes = new Map<string, PlainObject>();
  for (const candidate of flow.nodes) {
    const node = object(candidate, '流程节点'); validName(node.id, '节点 ID');
    if (nodes.has(node.id)) throw new Error(`流程 ${name} 存在重复节点: ${node.id}`);
    if (!['agent', 'approval', 'check', 'doc', 'human', 'action'].includes(node.type)) throw new Error(`节点 ${node.id} 类型无效`);
    if (node.execution !== undefined) {
      const execution = object(node.execution, `节点 ${node.id} execution`);
      if (execution.mode !== undefined && !['inline', 'subagent'].includes(execution.mode)) throw new Error(`节点 ${node.id} 的 execution.mode 只能是 inline 或 subagent`);
      if (execution.parallel !== undefined && typeof execution.parallel !== 'boolean') throw new Error(`节点 ${node.id} 的 execution.parallel 必须是布尔值`);
      if (execution.group !== undefined && (typeof execution.group !== 'string' || !execution.group.trim())) throw new Error(`节点 ${node.id} 的 execution.group 必须是非空字符串`);
      if (node.type !== 'agent' && (execution.mode !== undefined || execution.parallel !== undefined || execution.group !== undefined)) throw new Error(`节点 ${node.id} 只有 agent 节点可以声明 execution`);
      if (node.taskExecution === true && (execution.mode !== undefined || execution.parallel === true || execution.group !== undefined)) throw new Error(`节点 ${node.id} 是 taskExecution 节点，执行方式由各 task.execution 决定`);
      if (execution.parallel === true && (execution.mode !== 'subagent' || !execution.group)) throw new Error(`节点 ${node.id} 设置 execution.parallel 时必须指定 mode: subagent 和 group`);
      if (execution.group !== undefined && execution.parallel !== true) throw new Error(`节点 ${node.id} 设置 execution.group 时必须设置 parallel: true`);
    }
    if (node.resourceSelection !== undefined && typeof node.resourceSelection !== 'boolean') {
      const selection = object(node.resourceSelection, `节点 ${node.id} resourceSelection`);
      if (Object.hasOwn(selection, 'steps')) throw new Error(`节点 ${node.id} 不支持 resourceSelection.steps；请使用 mode、skills、mcp、tools、order 和 inputs 分组配置`);
      if (!['choose', 'all', 'none'].includes(selection.mode)) throw new Error(`节点 ${node.id} 的 resourceSelection.mode 只能是 choose、all 或 none`);
      for (const key of ['skills', 'mcp', 'tools', 'order', 'inputs']) {
        if (selection[key] !== undefined && !Array.isArray(selection[key])) throw new Error(`节点 ${node.id} 的 resourceSelection.${key} 必须是列表`);
      }
      const skills = (selection.skills ?? []) as unknown[];
      const mcps = (selection.mcp ?? []) as unknown[];
      const tools = (selection.tools ?? []) as unknown[];
      const order = (selection.order ?? []) as unknown[];
      const inputs = (selection.inputs ?? []) as unknown[];
      const skillNames = skills.map((candidate, index) => {
        const skill = typeof candidate === 'string' ? { name: candidate } : object(candidate, `节点 ${node.id} resourceSelection.skills[${index}]`);
        if (typeof skill.name !== 'string' || !skill.name.trim()) throw new Error(`节点 ${node.id} resourceSelection.skills[${index}].name 必须是文本`);
        return skill;
      });
      const mcpEntries = mcps.map((candidate, index) => {
        const mcp = typeof candidate === 'string' ? { server: candidate } : object(candidate, `节点 ${node.id} resourceSelection.mcp[${index}]`);
        if (typeof mcp.server !== 'string' || !mcp.server.trim()) throw new Error(`节点 ${node.id} resourceSelection.mcp[${index}].server 必须是文本`);
        if (mcp.tools !== undefined && (!Array.isArray(mcp.tools) || mcp.tools.some((tool: unknown) => typeof tool !== 'string'))) throw new Error(`节点 ${node.id} resourceSelection.mcp[${index}].tools 必须是字符串列表`);
        if (mcp.required !== undefined && typeof mcp.required !== 'boolean') throw new Error(`节点 ${node.id} resourceSelection.mcp[${index}].required 必须是布尔值`);
        return mcp;
      });
      if (tools.some((tool: unknown) => typeof tool !== 'string' || !tool.trim())) throw new Error(`节点 ${node.id} resourceSelection.tools 必须只包含非空文本`);
      if (order.some((item: unknown) => typeof item !== 'string')) throw new Error(`节点 ${node.id} resourceSelection.order 必须是字符串列表`);
      const resourceRefs = [
        ...skillNames.map(skill => `skill:${skill.name}`),
        ...mcpEntries.map(mcp => `mcp:${mcp.server}`),
        ...tools.map(tool => `tool:${tool}`),
      ];
      if (new Set(resourceRefs).size !== resourceRefs.length) throw new Error(`节点 ${node.id} resourceSelection 资源不能重复`);
      if (resourceRefs.length && (order.length !== resourceRefs.length || new Set(order).size !== order.length || order.some(item => !resourceRefs.includes(item as string)))) throw new Error(`节点 ${node.id} resourceSelection.order 必须按顺序列出全部资源 ID`);
      for (const [index, candidate] of skillNames.entries()) if (candidate.inputs !== undefined && !Array.isArray(candidate.inputs)) throw new Error(`节点 ${node.id} resourceSelection.skills[${index}].inputs 必须是列表`);
      for (const [index, candidate] of mcpEntries.entries()) if (candidate.inputs !== undefined && !Array.isArray(candidate.inputs)) throw new Error(`节点 ${node.id} resourceSelection.mcp[${index}].inputs 必须是列表`);
      const prerequisites: PlainObject = {
        skills: skillNames.map(skill => skill.name),
        mcp: mcpEntries.map(({ instructions: _instructions, inputs: _inputs, ...mcp }) => mcp),
        tools,
      };
      const instructions: PlainObject[] = [];
      for (const skill of skillNames) if (typeof skill.instructions === 'string') instructions.push({ resource: skill.name, instructions: skill.instructions });
      for (const mcp of mcpEntries) if (typeof mcp.instructions === 'string') instructions.push({ resource: mcp.server, instructions: mcp.instructions });
      node.prerequisites = prerequisites;
      node.resourceInstructions = instructions;
      node.userInputs = resourceInputs(selection);
    }
    if (node.userInputs !== undefined) {
      if (!Array.isArray(node.userInputs)) throw new Error(`节点 ${node.id} 的 userInputs 必须是列表`);
      const prerequisitesForInputs = object(node.prerequisites ?? {}, `节点 ${node.id} prerequisites`);
      const declaredResourceRefs = new Set<string>([
        ...(((prerequisitesForInputs.skills as string[] | undefined) ?? []).map(name => `skill:${name}`)),
        ...(((prerequisitesForInputs.mcp as PlainObject[] | undefined) ?? []).map(item => `mcp:${item.server}`)),
        ...(((prerequisitesForInputs.tools as string[] | undefined) ?? []).map(name => `tool:${name}`)),
      ]);
      const inputIds = new Set<string>();
      for (const [index, candidateInput] of node.userInputs.entries()) {
        const input = object(candidateInput, `节点 ${node.id} userInputs[${index}]`);
        if (typeof input.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(input.id) || inputIds.has(input.id)) throw new Error(`节点 ${node.id} 的 userInputs[${index}].id 无效或重复`);
        inputIds.add(input.id);
        if (typeof input.label !== 'string' || !input.label.trim()) throw new Error(`节点 ${node.id} 的 userInputs.${input.id}.label 必须是非空文本`);
        if (!['text', 'textarea', 'file', 'number', 'select', 'multiSelect', 'confirm'].includes(input.type)) throw new Error(`节点 ${node.id} 的 userInputs.${input.id}.type 类型无效`);
        if (input.required !== undefined && typeof input.required !== 'boolean') throw new Error(`节点 ${node.id} 的 userInputs.${input.id}.required 必须是布尔值`);
        if (input.type === 'select' || input.type === 'multiSelect') {
          if (input.source === 'ledger.tasks') continue;
          if (!Array.isArray(input.options) || input.options.length < 1) throw new Error(`节点 ${node.id} 的 userInputs.${input.id} 必须声明 options`);
          const values = new Set<string>();
          for (const candidateOption of input.options) {
            const option = object(candidateOption, `节点 ${node.id} 的 userInputs.${input.id}.option`);
            if (typeof option.value !== 'string' || !option.value.trim() || values.has(option.value)) throw new Error(`节点 ${node.id} 的 userInputs.${input.id} 选项值无效或重复`);
            if (typeof option.label !== 'string' || !option.label.trim()) throw new Error(`节点 ${node.id} 的 userInputs.${input.id} 选项 label 必须是非空文本`);
            if (option.description !== undefined && typeof option.description !== 'string') throw new Error(`节点 ${node.id} 的 userInputs.${input.id} 选项 description 必须是文本`);
            values.add(option.value);
          }
        } else if (input.options !== undefined) throw new Error(`节点 ${node.id} 的 userInputs.${input.id} 只有 select/multiSelect 可以声明 options`);
        for (const key of ['placeholder', 'help', 'whenResourceSelected']) if (input[key] !== undefined && typeof input[key] !== 'string') throw new Error(`节点 ${node.id} 的 userInputs.${input.id}.${key} 必须是文本`);
        if (typeof input.whenResourceSelected === 'string' && !declaredResourceRefs.has(input.whenResourceSelected)) throw new Error(`节点 ${node.id} 的输入 ${input.id} 引用了未声明资源：${input.whenResourceSelected}`);
      }
      const selectionMode = typeof node.resourceSelection === 'object' ? node.resourceSelection.mode : node.resourceSelection === true ? 'choose' : undefined;
      if (node.userInputs.length && selectionMode === 'choose' && inputIds.has('resources')) throw new Error(`节点 ${node.id} 的 userInputs.id 不能使用保留值 resources`);
    }
    if (node.bugApproval !== undefined && typeof node.bugApproval !== 'boolean') throw new Error(`节点 ${node.id} 的 bugApproval 必须是布尔值`);
    if (node.bugApproval === true && !['human','approval'].includes(node.type)) throw new Error(`节点 ${node.id} 声明 bugApproval 时必须是 approval 类型`);
    if (node.taskSplit !== undefined && typeof node.taskSplit !== 'boolean') throw new Error(`节点 ${node.id} 的 taskSplit 必须是布尔值`);
    if (node.executionModeRequired !== undefined && typeof node.executionModeRequired !== 'boolean') throw new Error(`节点 ${node.id} 的 executionModeRequired 必须是布尔值`);
    if (node.executionModeRequired === true && node.taskSplit !== true) throw new Error(`节点 ${node.id} 设置 executionModeRequired 时必须声明 taskSplit: true`);
    if (node.taskTarget !== undefined && typeof node.taskTarget !== 'string') throw new Error(`节点 ${node.id} 的 taskTarget 必须是节点 ID`);
    if (node.taskExecution !== undefined && typeof node.taskExecution !== 'boolean') throw new Error(`节点 ${node.id} 的 taskExecution 必须是布尔值`);
    if ((node.taskSplit === true || node.taskExecution === true) && node.type !== 'agent') throw new Error(`节点 ${node.id} 只有 agent 节点可以声明 taskSplit/taskExecution`);
    if (node.taskTarget !== undefined && node.taskSplit !== true) throw new Error(`节点 ${node.id} 声明 taskTarget 时必须设置 taskSplit: true`);
    if (node.taskExecution === true && node.taskSplit === true) throw new Error(`节点 ${node.id} 不能同时作为任务拆分节点和任务执行节点`);
    if (node.dependsOn !== undefined && (!Array.isArray(node.dependsOn) || node.dependsOn.some((id: any) => typeof id !== 'string'))) throw new Error(`节点 ${node.id} 依赖格式无效`);
    nodes.set(node.id, node);
  }
  const parallelGroups = new Map<string, PlainObject[]>();
  for (const node of nodes.values()) {
    const group = (node.execution as PlainObject | undefined)?.group;
    if (group === undefined) continue;
    const members = parallelGroups.get(group as string) ?? [];
    members.push(node); parallelGroups.set(group as string, members);
  }
  for (const [group, members] of parallelGroups) {
    if (members.length < 2) throw new Error(`并行组 ${group} 至少需要两个节点`);
    if (members.some(node => node.type !== 'agent' || (node.execution as PlainObject | undefined)?.mode !== 'subagent' || (node.execution as PlainObject | undefined)?.parallel !== true)) throw new Error(`并行组 ${group} 只能包含 execution.mode: subagent 且 parallel: true 的 agent 节点`);
    const deps = JSON.stringify(members[0].dependsOn ?? []);
    if (members.some(node => JSON.stringify(node.dependsOn ?? []) !== deps)) throw new Error(`并行组 ${group} 的节点必须声明相同的 dependsOn，才能同时就绪`);
  }
  for (const node of nodes.values()) {
    if (node.taskTarget !== undefined) {
      const target = nodes.get(node.taskTarget);
      if (!target) throw new Error(`节点 ${node.id} 的 taskTarget 不存在：${node.taskTarget}`);
      if (target.type !== 'agent' || target.taskExecution !== true) throw new Error(`节点 ${node.id} 的 taskTarget ${node.taskTarget} 必须是 taskExecution: true 的 agent 节点`);
      const dependsOnPlanner = (id: string, seen = new Set<string>()): boolean => {
        if (id === node.id) return true;
        if (seen.has(id)) return false;
        seen.add(id);
        return (nodes.get(id)?.dependsOn ?? []).some((dependency: string) => dependsOnPlanner(dependency, seen));
      };
      if (!dependsOnPlanner(target.id)) throw new Error(`节点 ${node.id} 的任务执行目标 ${target.id} 必须依赖该任务拆分节点`);
    }
  }
  const visiting = new Set<string>(), visited = new Set<string>();
  function visit(id: string): void {
    if (visiting.has(id)) throw new Error(`流程 ${name} 依赖存在环: ${id}`);
    if (visited.has(id)) return;
    const node = nodes.get(id); if (!node) throw new Error(`流程 ${name} 引用了未知节点: ${id}`);
    visiting.add(id); for (const dep of node.dependsOn ?? []) visit(dep); visiting.delete(id); visited.add(id);
  }
  for (const id of nodes.keys()) visit(id);
  return flow;
}

/** 列出可选流程模板：包内 assets/flows 与项目 .spec/flows 的并集，标题取 YAML 的 title。 */
export async function listFlowTemplates(root: string): Promise<{ name: string; title: string; source: 'builtin' | 'project' }[]> {
  const found = new Map<string, { name: string; title: string; source: 'builtin' | 'project' }>();
  for (const [dir, source] of [[path.join(packageRoot, 'assets', 'flows'), 'builtin'], [path.join(root, '.spec', 'flows'), 'project']] as const) {
    let entries: string[];
    try { entries = (await readdir(dir)).filter(item => item.endsWith('.yaml')); }
    catch (error: any) { if (error?.code === 'ENOENT') continue; throw error; }
    for (const entry of entries) {
      const name = entry.slice(0, -5);
      try { validName(name, '流程名称'); } catch { continue; }
      try {
        const raw = await readYaml(path.join(dir, entry));
        if (raw.name !== name || !Array.isArray(raw.nodes)) continue;
        found.set(name, { name, title: typeof raw.title === 'string' && raw.title ? raw.title : name, source });
      } catch { /* 非法 YAML 不进入候选，加载时再报具体错误 */ }
    }
  }
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name));
}

