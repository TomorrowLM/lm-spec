import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SubagentHandoffRequest } from '../adapters/contract.ts';
import { projectSkillsRoot, sharedSkillsRoot } from '../resources/skills/index.ts';
import { projectPath, type PlainObject } from '../project/config/index.ts';
import type { DesignContext } from '../documents/design/context.ts';

async function readFirst(candidates: string[]): Promise<{ path: string; content: string } | undefined> {
  for (const candidate of candidates) {
    try { return { path: candidate, content: await readFile(candidate, 'utf8') }; }
    catch (error: any) { if (error?.code !== 'ENOENT') throw error; }
  }
  return undefined;
}

/** Resolve the portable task packet; host adapters decide how the packet reaches an agent session. */
export async function buildSubagentHandoffRequest(input: {
  root: string;
  context: DesignContext;
  task: PlainObject;
  node: PlainObject;
  taskId: string;
  runId: string;
  prompt: string;
  label: string;
  briefFile: string;
}): Promise<SubagentHandoffRequest> {
  const brief = await readFirst([await projectPath(input.root, input.briefFile)]);

  const resources: { path: string; content?: string }[] = [];
  const files = brief ? [brief.path] : [];
  for (const resource of (Array.isArray(input.task.resources) ? input.task.resources : []) as string[]) {
    const resolved = path.isAbsolute(resource) ? resource : path.resolve(input.root, resource);
    const fromDesign = path.resolve(input.root, input.context.designRef, resource);
    const found = await readFirst([resolved, fromDesign]);
    if (found) {
      resources.push({ path: found.path, content: found.content });
      files.push(found.path);
    }
  }

  const resourceInstructions = Array.isArray(input.node.resourceInstructions) ? input.node.resourceInstructions as PlainObject[] : [];
  const skillNames = Array.isArray(input.node.prerequisites?.skills) ? input.node.prerequisites.skills as string[] : [];
  const skills: { name: string; path: string; content?: string }[] = [];
  const missingSkills: string[] = [];
  for (const name of skillNames) {
    const found = await readFirst([
      path.join(projectSkillsRoot(input.root), name, 'SKILL.md'),
      path.join(sharedSkillsRoot(), name, 'SKILL.md'),
    ]);
    if (!found) { missingSkills.push(name); continue; }
    skills.push({ name, path: found.path, content: found.content });
    files.push(found.path);
  }

  const mcpDeclarations: unknown[] = Array.isArray(input.node.prerequisites?.mcp) ? input.node.prerequisites.mcp : [];
  const mcps = mcpDeclarations.map((entry: any) => {
    const server = typeof entry === 'string' ? entry : entry?.server;
    if (typeof server !== 'string' || !server) return undefined;
    const instruction = resourceInstructions.find(item => item.resource === server)?.instructions;
    return {
      server,
      ...(Array.isArray(entry?.tools) ? { tools: entry.tools.filter((tool: unknown): tool is string => typeof tool === 'string') } : {}),
      ...(typeof instruction === 'string' ? { instructions: instruction } : {}),
      ...(typeof entry?.required === 'boolean' ? { required: entry.required } : {}),
    };
  }).filter((entry): entry is NonNullable<typeof entry> => Boolean(entry));
  const resourceContext = {
    mcpMode: input.context.config.resources?.mcpMode === 'gateway' ? 'gateway' as const : 'local' as const,
    resources, skills, mcps, missingSkills,
  };
  return {
    workspaceRoot: input.root,
    prompt: input.prompt,
    files: [...new Set(files)],
    taskId: input.taskId,
    designId: input.context.designId,
    runId: input.runId,
    label: input.label,
    brief: brief?.content ?? '',
    resourceContext,
  };
}
