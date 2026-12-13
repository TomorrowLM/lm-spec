import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOK_CONFIG_NAME = 'lm-spec-agent-stop.json';
const HOOK_SCRIPT_NAME = 'lm-spec-agent-stop.cjs';
const HOOK_OWNER_NAME = 'lm-spec-agent-stop.managed';
const HOOK_MARKER = 'managed-by-lm-spec';

export interface CopilotStopHookResult {
  action: string;
  warning?: string;
}

function hooksDirectory(): string {
  const copilotHome = process.env.COPILOT_HOME;
  return path.join(copilotHome || path.join(homedir(), '.copilot'), 'hooks');
}

function packageAsset(...segments: string[]): string {
  const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
  const packageRoot = path.resolve(moduleDirectory, '../../');
  return path.join(packageRoot, ...segments);
}

function hookConfiguration(scriptPath: string, cliPath: string): string {
  const hookCommand = process.platform === 'win32'
    ? { powershell: `& "${process.execPath.replace(/`/g, '``').replace(/"/g, '`"')}" "${scriptPath.replace(/`/g, '``').replace(/"/g, '`"')}"` }
    : { bash: `'${process.execPath.replace(/'/g, `'\\''`)}' '${scriptPath.replace(/'/g, `'\\''`)}'` };
  return `${JSON.stringify({
    version: 1,
    hooks: {
      agentStop: [{
        type: 'command',
        ...hookCommand,
        timeoutSec: 12,
        env: { LM_SPEC_BIN: cliPath },
      }],
    },
  }, null, 2)}\n`;
}

async function readOptional(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/** Install the user-level Copilot Stop hook without replacing unrelated hook files. */
export async function syncCopilotStopHook(preview: boolean): Promise<CopilotStopHookResult> {
  const directory = hooksDirectory();
  const configPath = path.join(directory, HOOK_CONFIG_NAME);
  const scriptPath = path.join(directory, HOOK_SCRIPT_NAME);
  const ownerPath = path.join(directory, HOOK_OWNER_NAME);
  const cliPath = packageAsset('bin', 'lm-spec.js');
  const config = hookConfiguration(scriptPath, cliPath);
  const [owner, existingConfig, existingScript] = await Promise.all([
    readOptional(ownerPath),
    readOptional(configPath),
    readOptional(scriptPath),
  ]);

  if (owner !== undefined && owner !== HOOK_MARKER) {
    return { action: '', warning: `Copilot hook 标记文件内容不属于 lm-spec，未覆盖：${ownerPath}` };
  }
  if (owner === undefined && (existingConfig !== undefined || existingScript !== undefined)) {
    return { action: '', warning: `Copilot hook 目标文件已存在且未标记为 lm-spec 管理，未覆盖：${directory}` };
  }

  const action = owner === undefined
    ? `拟安装 Copilot agentStop 门禁到 ${directory}`
    : `Copilot agentStop 门禁已安装到 ${directory}`;
  if (preview) return { action };

  await mkdir(directory, { recursive: true });
  await copyFile(packageAsset('assets', 'hooks', 'copilot', HOOK_SCRIPT_NAME), scriptPath);
  await writeFile(configPath, config, 'utf8');
  await writeFile(ownerPath, HOOK_MARKER, 'utf8');
  return { action: owner === undefined ? `Copilot agentStop 门禁已安装到 ${directory}` : action };
}
