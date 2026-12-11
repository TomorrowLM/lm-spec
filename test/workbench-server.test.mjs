import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startDoctorWorkbench } from '../dist/project/workbench/server.js';
import { registerProject } from '../dist/project/workbench/registry.js';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('Doctor 工作台只在回环地址提供页面和实时状态 API', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-dashboard-home-'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-dashboard-project-'));
  const previousHome = process.env.LM_SPEC_HOME;
  process.env.LM_SPEC_HOME = home;
  let server;
  try {
    await mkdir(path.join(root, '.spec'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), 'version: 2\nflows: { enabled: [demo], default: demo }\nfeatures: { mode: module }\noutput: { root: docs, design: { dir: design } }\n');
    await registerProject(root);
    server = await startDoctorWorkbench({ healthy: true, issues: [] });
    const page = await fetch(server.url);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /项目工作台/);
    const stateResponse = await fetch(new URL('/api/state', server.url));
    assert.equal(stateResponse.status, 200);
    const state = await stateResponse.json();
    assert.equal(state.doctor.healthy, true);
    assert.equal(state.projects.length, 1);
    assert.equal(state.projects[0].root, root);
    const missing = await fetch(new URL('/missing', server.url));
    assert.equal(missing.status, 404);
  } finally {
    if (server) await server.close();
    if (previousHome === undefined) delete process.env.LM_SPEC_HOME;
    else process.env.LM_SPEC_HOME = previousHome;
    await cleanupWorkspace(root);
    await cleanupWorkspace(home);
  }
});
