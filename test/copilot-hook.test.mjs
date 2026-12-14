import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { syncCopilotStopHook } from '../dist/adapters/copilot/hooks/stop.js';

test('Copilot Stop hook 从 npm 包根目录安装资源并指向包内 CLI', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-copilot-hook-'));
  const previous = process.env.COPILOT_HOME;
  try {
    process.env.COPILOT_HOME = root;
    const result = await syncCopilotStopHook(false);
    assert.match(result.action, /已安装/);

    const directory = path.join(root, 'hooks');
    const script = path.join(directory, 'lm-spec-agent-stop.cjs');
    await stat(script);
    const config = JSON.parse(await readFile(path.join(directory, 'lm-spec-agent-stop.json'), 'utf8'));
    const command = config.hooks.agentStop[0];
    const configuredCli = command.env.LM_SPEC_BIN;
    assert.equal(configuredCli, path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'lm-spec.js'));
    await stat(configuredCli);
  } finally {
    if (previous === undefined) delete process.env.COPILOT_HOME;
    else process.env.COPILOT_HOME = previous;
    await rm(root, { recursive: true, force: true });
  }
});
