import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';
import { credentialsFile, readCredentials, writeServerCredentials, resolveCredentials, credentialStatuses } from '../dist/mcp/credentials/index.js';
import { loadCatalog } from '../dist/resources/catalog/index.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('凭据写入用户级文件，按服务合并保留，读取顺序为文件优先 env 兜底', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cred-'));
  const environment = { ...process.env, LM_SPEC_HOME: path.join(root, 'lm-home') };
  delete environment.FIGMA_API_KEY;
  delete environment.YUNXIAO_TOKEN;
  try {
    const catalog = await loadCatalog(root, environment);
    // 初始为空。
    assert.deepEqual(await readCredentials(environment), {});
    const file = await writeServerCredentials('figma', { FIGMA_API_KEY: 'figd_test_a' }, environment);
    assert.equal(file, credentialsFile(environment));
    await writeServerCredentials('yunxiao', { YUNXIAO_TOKEN: 'pt-test-b' }, environment);
    const stored = await readCredentials(environment);
    assert.deepEqual(stored.figma, { FIGMA_API_KEY: 'figd_test_a' });
    assert.deepEqual(stored.yunxiao, { YUNXIAO_TOKEN: 'pt-test-b' });
    // 同服务再次写入按键合并，不丢其他键。
    await writeServerCredentials('figma', { EXTRA_KEY: 'x' }, environment);
    assert.equal((await readCredentials(environment)).figma.FIGMA_API_KEY, 'figd_test_a');
    // 文件优先于 env。
    const resolved = await resolveCredentials(catalog.mcps.figma, { ...environment, FIGMA_API_KEY: 'env-value' });
    assert.deepEqual(resolved.missing, []);
    assert.equal(resolved.values.FIGMA_API_KEY, 'figd_test_a');
    // 文件缺失时 env 兜底。
    const envOnly = await resolveCredentials(catalog.mcps.yunxiao, { ...environment, LM_SPEC_HOME: path.join(root, 'empty'), YUNXIAO_TOKEN: 'env-token' });
    assert.equal(envOnly.values.YUNXIAO_TOKEN, 'env-token');
    // 都没有时报告缺失键名。
    const missing = await resolveCredentials(catalog.mcps.yunxiao, { ...environment, LM_SPEC_HOME: path.join(root, 'empty') });
    assert.deepEqual(missing.missing, ['YUNXIAO_TOKEN']);
    // 状态列表只含键名与来源，不含值。
    const statuses = await credentialStatuses(catalog, environment);
    const figma = statuses.find(item => item.name === 'figma');
    assert.equal(figma.ready, true);
    assert.equal(figma.keys[0].source, 'file');
    assert.ok(!JSON.stringify(statuses).includes('figd_test_a'), '状态输出不得回显凭据值');
    // 文件内容是合法 YAML 且带警示头。
    const raw = await readFile(file, 'utf8');
    assert.match(raw, /不进 Git/);
    assert.equal(parse(raw).figma.FIGMA_API_KEY, 'figd_test_a');
  } finally { await cleanupWorkspace(root); }
});

test('损坏的凭据文件给出明确错误而不是静默忽略', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-cred-bad-'));
  const environment = { ...process.env, LM_SPEC_HOME: path.join(root, 'lm-home') };
  try {
    await mkdir(environment.LM_SPEC_HOME, { recursive: true });
    await writeFile(credentialsFile(environment), '- 不是对象\n');
    await assert.rejects(() => readCredentials(environment), /顶层必须是/);
    await writeFile(credentialsFile(environment), 'figma:\n  FIGMA_API_KEY: 123\n');
    await assert.rejects(() => readCredentials(environment), /必须是非空字符串/);
  } finally { await cleanupWorkspace(root); }
});
