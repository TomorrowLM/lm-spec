import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cleanupWorkspace } from './helpers/workspace.mjs';
import { registerProject } from '../dist/project/workbench/registry.js';
import { collectWorkbenchState } from '../dist/project/workbench/state.js';

test('工作台按 tasks.execution.agent 多重分类项目并从账本汇总 Design 与节点状态', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-monitor-home-'));
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-monitor-project-'));
  const env = { LM_SPEC_HOME: home };
  try {
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 2', 'flows: { enabled: [demo], default: demo }', 'features: { mode: module }',
      'agents: { default: codex }', 'resources: { skills: [], mcps: [] }',
      'output: { root: docs, features: { dir: features }, design: { dir: design, ledger: tasks.json } }', '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'flows', 'demo.yaml'), [
      'version: 2', 'name: demo', 'nodes:', '  - id: build', '    name: Build', '    type: agent', '    lifecycle: { routing: [{ id: build-task-registration, trigger: 已确认任务方案后登记任务, then: { action: task.register } }, { on: { event: task-ready, id: build-task-registration }, then: { action: task.dispatch } }] }', '',
    '  - id: review', '    name: Review', '    type: human', '    dependsOn: [build]', '    lifecycle: { start: { interactions: [{ id: confirmed, type: confirm, label: Review, required: true }] } }', '',
    '  - id: finish', '    name: Finish', '    type: agent', '    dependsOn: [review]', '',
    ].join('\n'));
    const designDir = path.join(root, 'docs', 'design', '2026-12-11-demo-design');
    await mkdir(designDir, { recursive: true });
    await writeFile(path.join(designDir, 'tasks.json'), JSON.stringify({
      schemaVersion: 2, revision: 4, designId: '2026-12-11-demo-design', flow: 'demo', title: 'Two Agent Design',
      nodes: [{ id: 'build', status: 'running' }, { id: 'review', status: 'pending' }, { id: 'finish', status: 'pending' }],
      tasks: [
        { id: 'task-1', nodeId: 'build', title: 'Copilot work', dependsOn: [], resultFile: 'result-1.md', execution: { mode: 'subagent', agent: 'copilot' }, status: 'running', attempt: 1, runtimes: [] },
        { id: 'task-2', nodeId: 'build', title: 'DSH work', dependsOn: [], resultFile: 'result-2.md', execution: { mode: 'subagent', agent: 'dsh' }, status: 'pending', attempt: 1, runtimes: [] },
      ],
    }), 'utf8');
    await registerProject(root, env);

    const state = await collectWorkbenchState(env);
    assert.equal(state.projects.length, 1);
    assert.deepEqual(state.projects[0].agents, ['copilot', 'dsh']);
    assert.ok(!state.projects[0].agents.includes('codex'), '不得按 agents.default 分类');
    assert.equal(state.projects[0].designs.length, 1);
    assert.equal(state.projects[0].designs[0].status, 'running');
    assert.deepEqual(state.projects[0].designs[0].tasks.map(task => task.agent), ['copilot', 'dsh']);
    assert.equal(state.projects[0].designs[0].progress.total, 3);
  } finally {
    await cleanupWorkspace(root);
    await cleanupWorkspace(home);
  }
});
