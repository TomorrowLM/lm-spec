import { readFile } from 'node:fs/promises';
import path from 'node:path';
import type { SubagentHandoffRequest } from '../adapters/contract.ts';
import { projectPath, type PlainObject } from '../project/config/index.ts';
import type { DesignContext } from '../documents/design/context.ts';
import { resolveSubagentResources } from '../resources/handoff.ts';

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
      resources.push({ path: found.path });
      files.push(found.path);
    }
  }

  const resolvedResources = await resolveSubagentResources({
    root: input.root,
    config: input.context.config as unknown as PlainObject,
    node: input.node,
  });
  files.push(...resolvedResources.files);
  const resourceContext = { ...resolvedResources.resourceContext, resources };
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
