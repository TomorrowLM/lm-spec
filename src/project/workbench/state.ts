import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { deriveFlowView } from '../../controller/flow-state.js';
import { loadFlow } from '../config/index.js';
import { loadProjectContext } from '../../documents/design/context.js';
import { projectPath } from '../config/common.js';
import { readLedger } from '../../storage/ledger/index.js';
import type { Ledger, Task } from '../../storage/ledger/types.js';
import { readProjectRegistry, type RegisteredProject } from './registry.js';

export interface WorkbenchTask {
  id: string; nodeId: string; title: string; status: string; agent: string | null; runId?: string; startedAt?: string;
}
export interface WorkbenchNode { id: string; name: string; type: string; executionMode?: 'inline' | 'subagent'; parallel?: boolean; executionGroup?: string; status: string; tasks: WorkbenchTask[] }
export interface WorkbenchDesign {
  id: string; title: string; flow: string; status: string; progress: { done: number; total: number };
  agents: string[]; taskCounts: Record<string, number>; nodes: WorkbenchNode[]; tasks: WorkbenchTask[]; lastActivityAt: string | null; error?: string;
}
export interface WorkbenchProject extends RegisteredProject { agents: string[]; designs: WorkbenchDesign[]; error?: string }
export interface WorkbenchState { generatedAt: string; projects: WorkbenchProject[] }

function taskAgent(task: Task): string | null {
  const assigned = task.execution?.agent;
  if (typeof assigned === 'string' && assigned && assigned !== 'auto') return assigned;
  const runtimeAgents = [...new Set((task.runtimes ?? []).map(runtime => runtime.agent).filter((agent): agent is string => typeof agent === 'string' && Boolean(agent)))];
  if (runtimeAgents.length) return runtimeAgents.at(-1)!;
  return typeof task.executor === 'string' && task.executor && task.executor !== 'auto' ? task.executor : null;
}

function latestActivity(ledger: Ledger): string | null {
  const values = [
    ...ledger.nodes.flatMap(node => [node.completedAt, node.decidedAt]),
    ...ledger.tasks.flatMap(task => (task.runtimes ?? []).flatMap(runtime => [runtime.startedAt, runtime.completedAt])),
  ].filter((value): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)));
  return values.sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
}

function taskView(task: Task): WorkbenchTask {
  const runtime = task.runtimes?.at(-1);
  return {
    id: task.id, nodeId: task.nodeId, title: task.title, status: task.status,
    agent: taskAgent(task),
    ...(runtime?.id ? { runId: runtime.id } : {}),
    ...(runtime?.startedAt ? { startedAt: runtime.startedAt } : {}),
  };
}

async function scanProject(project: RegisteredProject): Promise<WorkbenchProject> {
  const result: WorkbenchProject = { ...project, agents: [], designs: [] };
  try {
    const context = await loadProjectContext(project.root);
    const directory = await projectPath(project.root, context.designsDir);
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const agents = new Set<string>();
    const ledgerName = context.config.output.design.ledger ?? 'tasks.json';
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const designRelative = path.posix.join(context.designsDir, entry.name);
      const ledgerRelative = path.posix.join(designRelative, ledgerName);
      const ledgerFile = await projectPath(project.root, ledgerRelative);
      let ledger: Ledger;
      try { ledger = await readLedger(ledgerFile); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        result.designs.push({
          id: entry.name, title: entry.name, flow: '', status: 'error', progress: { done: 0, total: 0 },
          agents: [], taskCounts: {}, nodes: [], tasks: [], lastActivityAt: null, error: (error as Error).message,
        });
        continue;
      }
      try {
        const flow = context.flows[ledger.flow] ?? await loadFlow(project.root, ledger.flow, context.config.variables ?? {}, context.config);
        const view = deriveFlowView(ledger, flow);
        const tasks = ledger.tasks.map(taskView);
        const designAgents = new Set<string>();
        for (const task of tasks) if (task.agent) { agents.add(task.agent); designAgents.add(task.agent); }
        const nodes: WorkbenchNode[] = view.nodes.map(node => ({
          id: node.id, name: node.name, type: node.type, executionMode: node.executionMode,
          parallel: node.parallel, executionGroup: node.executionGroup, status: node.status,
          tasks: tasks.filter(task => task.nodeId === node.id),
        }));
        const taskCounts: Record<string, number> = {};
        for (const task of tasks) taskCounts[task.status] = (taskCounts[task.status] ?? 0) + 1;
        result.designs.push({
          id: ledger.designId || entry.name, title: ledger.title || ledger.designId || entry.name,
          flow: ledger.flow, status: view.flowStatus === 'waiting_confirmation' ? 'waiting' : view.flowStatus,
          progress: { done: nodes.filter(node => ['completed', 'reviewed', 'confirmed'].includes(node.status)).length, total: nodes.length },
          agents: [...designAgents].sort((a, b) => a.localeCompare(b)), taskCounts, nodes, tasks, lastActivityAt: latestActivity(ledger),
        });
      } catch (error) {
        result.designs.push({
          id: ledger.designId || entry.name, title: ledger.title || ledger.designId || entry.name,
          flow: ledger.flow, status: 'error', progress: { done: 0, total: ledger.nodes.length },
          agents: [...new Set(ledger.tasks.map(taskAgent).filter((agent): agent is string => Boolean(agent)))], taskCounts: {}, nodes: [], tasks: ledger.tasks.map(taskView), lastActivityAt: latestActivity(ledger), error: (error as Error).message,
        });
        for (const task of ledger.tasks) { const agent = taskAgent(task); if (agent) agents.add(agent); }
      }
    }
    result.agents = [...agents].sort((a, b) => a.localeCompare(b));
    result.designs.sort((a, b) => b.id.localeCompare(a.id));
  } catch (error) {
    result.error = (error as Error).message;
  }
  return result;
}

/** 每次页面轮询直接读取登记项目中的账本，索引只保存项目路径与最近使用时间。 */
export async function collectWorkbenchState(environment: NodeJS.ProcessEnv = process.env): Promise<WorkbenchState> {
  const registry = await readProjectRegistry(environment);
  const projects = await Promise.all(registry.projects.map(scanProject));
  return { generatedAt: new Date().toISOString(), projects };
}
