import { randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { currentRun, taskAttempt, taskReworkCount, taskSession } from '../controller/operations.js';
import { readLedger } from '../storage/ledger/index.js';
import type { FlowNode, Ledger, Verdict } from '../storage/ledger/types.js';
import { createAdapter, detectHost } from '../adapters/index.js';
import { applyNodeResources, loadFlow, projectPath, readLayered, readYaml, validName, type PlainObject } from '../project/config/index.js';
import { hasFlag, flagValue, parseArgs, requireValue, workspaceRoot, type ParsedArgs } from './args.js';
import { deriveFlowView, mergePlan } from '../controller/flow-state.js';
import { runOperation } from '../runtime/client.js';
import { runtimeEndpoint } from '../runtime/index.js';
import { classifyChange, createDesignContext, evidencePath, ledgerPath, loadProjectContext, nodeVariables, openDesign, expandPlaceholders, reworkPath, taskResultPath, today, type DesignContext } from '../documents/design/context.js';
import { nodeOutputPaths, nodeOutputSpecs } from '../nodes/outputs.js';
import { BUILTIN_TEMPLATE_NAMES, renderTemplate, resolveTemplate } from '../documents/templates/index.js';
import { previewInit, applyInit, renderLmSpecSkillContent, type InitApplyResult, type InitPreview } from '../project/init/index.js';
import { syncBidirectional } from '../project/sync/bidirectional.js';
import { applyFeature, previewFeature, type FeaturePreview } from '../documents/features/index.js';
import { listSharedSkills, projectSkillsRoot, sharedSkillsRoot } from '../resources/skills/index.js';
import { probeResources } from '../resources/probe.js';
import { type ResourceProbe } from '../resources/types.js';
import { previewSkillInstall, applySkillInstall, type SkillInstallApplyResult, type SkillInstallPreview, type SkillInstallTarget } from '../resources/skills/install.js';
import { loadCatalog } from '../resources/catalog/index.js';
import { loadAgents, type AgentDefinition } from '../resources/agents/index.js';
import { previewMcpConfig, expandMcpConfigTargets, applyMcpConfig, type McpAgent, type McpConfigPreview, type McpConfigApplyResult, type McpScope } from '../mcp/config/index.js';
import { previewResourceConfig, applyResourceConfig, previewUserResources, applyUserResources, type ResourceConfigPreview } from '../project/config/user-resources.js';
import { refreshCache, CONFIG_CACHE_PATH, FLOW_CACHE_DIR } from '../project/config/cache.js';
import { afterGitNexusInit, parseGitNexusChoice } from './wizard/gitnexus.js';
import { initWizard } from './wizard/init.js';
import { WizardCancel, runSteps, type WizardIO, type WizardStep } from './wizard/engine.js';
import { createTextIO } from './wizard/text.js';
import { createTuiIO } from './wizard/tui.js';
import { applyClean, previewClean, type CleanPreview } from '../project/clean/index.js';

export function output(value: unknown): void { console.log(typeof value === 'string' ? value : JSON.stringify(value, null, 2)); }

export async function readJsonFile(root: string, relative: string, label: string): Promise<PlainObject> {
  const absolute = await projectPath(root, relative);
  let text: string;
  try { text = await readFile(absolute, 'utf8'); }
  catch { throw new Error(`${label} 读取失败: ${relative}`); }
  return JSON.parse(text) as PlainObject;
}

import { syncNodeStatuses } from '../controller/sync.js';
export { syncNodeStatuses } from '../controller/sync.js';

/** 优先读取 --design；--change 用于旧命令兼容。 */
export async function resolveDesign(root: string, parsed: ParsedArgs, command: string, position = -1): Promise<DesignContext> {
  const flow = flagValue(parsed.flags, 'flow');
  const slug = flagValue(parsed.flags, 'design') ?? flagValue(parsed.flags, 'change') ?? parsed.positional[position];
  if (slug) return openDesign(root, slug, flow);
  const base = await loadProjectContext(root);
  const absolute = await projectPath(root, base.designsDir);
  const entries = await readdir(absolute, { withFileTypes: true }).catch(() => []);
  const changes: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try { await readFile(path.join(absolute, entry.name, base.config.output.design.ledger ?? 'tasks.json'), 'utf8'); changes.push(entry.name); } catch { /* 非需求目录 */ }
  }
  if (changes.length === 1) return openDesign(root, changes[0], flow);
  if (!changes.length) throw new Error(`${command} 找不到任何需求；先执行 lm-spec task start <slug> --title "..."`);
  throw new Error(`${command} 存在 ${changes.length} 个需求，请用 --design 指定其一：${changes.join('、')}`);
}

export function requirePosition(parsed: ParsedArgs, index: number, command: string, hint: string): string {
  const value = parsed.positional[index];
  if (!value) throw new Error(`${command} 需要 ${hint}`);
  return value;
}

/** 任务 ID 在同一需求内递增，便于终端与文档引用。 */
export { nextTaskId } from '../tasks/id.js';

export async function currentLedger(root: string, context: DesignContext): Promise<{ ledger: Ledger; relative: string }> {
  const relative = await ledgerPath(context);
  return { ledger: await syncNodeStatuses(root, context, relative), relative };
}

export { taskBrief } from '../tasks/brief.js';
