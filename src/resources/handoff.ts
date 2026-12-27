import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentResourceContext } from '../adapters/contract.ts';
import { projectSkillsRoot, sharedSkillsRoot } from './skills/index.ts';
import type { PlainObject } from '../project/config/index.js';

async function readSkill(candidates: string[]): Promise<{ path: string } | undefined> {
  for (const candidate of candidates) {
    try {
      await readFile(candidate, 'utf8');
      return { path: candidate };
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
    }
  }
  return undefined;
}

/** Resolve flow-declared skills and MCP metadata for any subagent handoff. */
export async function resolveSubagentResources(input: {
  root: string;
  config: PlainObject;
  node: PlainObject;
}): Promise<{ files: string[]; resourceContext: AgentResourceContext }> {
  const prerequisites = input.node.prerequisites && typeof input.node.prerequisites === 'object'
    ? input.node.prerequisites as PlainObject : {};
  const instructions = Array.isArray(input.node.resourceInstructions)
    ? input.node.resourceInstructions as PlainObject[] : [];
  const skills: AgentResourceContext['skills'] = [];
  const missingSkills: string[] = [];
  for (const name of Array.isArray(prerequisites.skills) ? prerequisites.skills : []) {
    if (typeof name !== 'string' || !name.trim()) continue;
    const found = await readSkill([
      path.join(projectSkillsRoot(input.root), name, 'SKILL.md'),
      path.join(sharedSkillsRoot(), name, 'SKILL.md'),
    ]);
    if (!found) missingSkills.push(name);
    else skills.push({ name, path: found.path });
  }
  const mcps = (Array.isArray(prerequisites.mcp) ? prerequisites.mcp : []).flatMap((entry: any) => {
    const server = typeof entry === 'string' ? entry : entry?.server;
    if (typeof server !== 'string' || !server.trim()) return [];
    const instruction = instructions.find(item => item.resource === server)?.instructions;
    return [{
      server,
      ...(Array.isArray(entry?.tools) ? { tools: entry.tools.filter((tool: unknown): tool is string => typeof tool === 'string') } : {}),
      ...(typeof instruction === 'string' ? { instructions: instruction } : {}),
      ...(typeof entry?.required === 'boolean' ? { required: entry.required } : {}),
    }];
  });
  const mcpMode = (input.config.resources as PlainObject | undefined)?.mcpMode === 'gateway' ? 'gateway' : 'local';
  return {
    files: skills.map(skill => skill.path),
    resourceContext: { mcpMode, resources: [], skills, mcps, missingSkills },
  };
}
