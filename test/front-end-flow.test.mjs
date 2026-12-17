import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadFlow } from '../dist/project/config/flow.js'
import { resolveTemplate } from '../dist/documents/templates/index.js'
import { deriveFlowView } from '../dist/controller/flow-state.js'

test('front-end Phase 2 分摘要、确认、文档；Phase 5 显式并行并等待汇合', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-front-end-flow-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const flow = await loadFlow(root, 'front-end', {}, {
    output: {
      root: 'docs',
      design: { dir: 'design', folder: '{date}-{slug}-design', entry: 'index.md', evidence: 'evidence.md', results: 'results/{taskId}.md' },
      guide: { dir: 'guide', readme: 'README.md', glossary: 'glossary.md', capability: 'capabilities/{capability}.md', scenario: 'scenarios/{scenario}.md' },
    },
  })
  const summary = flow.nodes.find(node => node.id === 'p2-summary')
  const approval = flow.nodes.find(node => node.id === 'p2-approval')
  const document = flow.nodes.find(node => node.id === 'p2-document')
  const split = flow.nodes.find(node => node.id === 'p3-split')
  const implement = flow.nodes.find(node => node.id === 'p4-implement')
  const verify = flow.nodes.find(node => node.id === 'p5-verify')
  const review = flow.nodes.find(node => node.id === 'p5-review')
  const discovery = flow.nodes.find(node => node.id === 'p1-discovery')

  assert.deepEqual(discovery.resourceSelection.mcp[0].inputs.map(input => input.id), ['yunxiaoWorkItemId'])
  assert.deepEqual(discovery.resourceSelection.mcp[1].inputs.map(input => input.id), ['figmaReference'])
  assert.deepEqual(discovery.userInputs.map(input => input.whenResourceSelected), ['mcp:yunxiao', 'mcp:figma'])

  assert.equal(summary.outputs, undefined)
  assert.match(summary.instructions, /不生成文档/)
  assert.deepEqual(approval.dependsOn, ['p2-summary'])
  assert.deepEqual(document.dependsOn, ['p2-approval'])
  assert.equal(document.outputs[0].template, 'front-end/feature-design')
  assert.match(document.outputs[0].file, /index\.md$/)

  assert.equal(split.taskSplit, true)
  assert.equal(split.taskTarget, 'p4-implement')
  assert.equal(split.executionModeRequired, true)
  assert.equal(split.outputs, undefined)
  assert.match(split.instructions, /lm-spec task add p3-split.*--mode/)
  assert.match(split.instructions, /不另写 implementation-plan\.md/)
  assert.match(split.instructions, /lm-spec node complete p3-split/)
  const designTemplate = await resolveTemplate(root, '.spec/templates', document.outputs[0].template)
  assert.match(designTemplate.content, /本节用于技术评审/)
  assert.match(designTemplate.content, /验收标准/)

  assert.equal(implement.taskExecution, true)
  assert.equal(implement.taskSplit, undefined)
  assert.deepEqual(implement.resourceSelection.skills, ['test-driven-development', 'gitnexus'])
  assert.deepEqual(implement.resourceSelection.order, ['skill:test-driven-development', 'skill:gitnexus'])
  assert.doesNotMatch(implement.instructions, /请用户选择|task add/)
  assert.match(implement.instructions, /只执行.*已登记/)
  assert.equal(implement.outputs[0].template, 'front-end/task-result')

  assert.equal(verify.type, 'agent')
  assert.equal(review.type, 'agent')
  assert.deepEqual(verify.execution, { mode: 'subagent', parallel: true, group: 'p5-checks' })
  assert.deepEqual(review.execution, { mode: 'subagent', parallel: true, group: 'p5-checks' })
  assert.deepEqual(verify.dependsOn, ['p4-merge-check'])
  assert.deepEqual(review.dependsOn, ['p4-merge-check'])
  assert.deepEqual(flow.nodes.find(node => node.id === 'p5-approval').dependsOn, ['p5-verify', 'p5-review'])

  const ledger = {
    nodes: flow.nodes.map(node => ({
      id: node.id, type: node.type, status: 'pending', dependsOn: node.dependsOn ?? [],
      ...(['p5-verify', 'p5-review'].includes(node.id) ? { inputAnswers: { resources: [] } } : {}),
    })),
    tasks: [], mergedApprovals: [], mergeWindow: [],
  }
  const statuses = new Map(deriveFlowView(ledger, flow).nodes.map(node => [node.id, node.status]))
  assert.equal(statuses.get('p5-verify'), 'pending')
  assert.equal(statuses.get('p5-review'), 'pending')
  ledger.tasks.push({ nodeId: 'p4-implement', status: 'reviewed' })
  for (const id of ['p1-discovery', 'p1-approval', 'p2-summary', 'p2-approval', 'p2-document', 'p3-split', 'p4-implement', 'p4-merge-check']) {
    const item = ledger.nodes.find(node => node.id === id)
    item.status = id.endsWith('approval') ? 'confirmed' : 'completed'
  }
  const ready = deriveFlowView(ledger, flow)
  const phase5 = new Map(ready.nodes.map(node => [node.id, node.status]))
  const verifyView = ready.nodes.find(node => node.id === 'p5-verify')
  assert.equal(phase5.get('p5-verify'), 'ready')
  assert.equal(phase5.get('p5-review'), 'ready')
  assert.equal(phase5.get('p5-approval'), 'pending')
  assert.equal(verifyView.executionMode, 'subagent')
  assert.equal(verifyView.parallel, true)
  assert.equal(verifyView.executionGroup, 'p5-checks')
  assert.match(verifyView.hint, /子代理阶段.*并行组 p5-checks.*代码审查/)
  assert.ok(ready.nextActions.some(action => action.includes('p5-verify')))
  assert.ok(ready.nextActions.some(action => action.includes('p5-review')))
  ledger.nodes.find(node => node.id === 'p5-verify').status = 'completed'
  assert.equal(new Map(deriveFlowView(ledger, flow).nodes.map(node => [node.id, node.status])).get('p5-approval'), 'pending')
  ledger.nodes.find(node => node.id === 'p5-review').status = 'completed'
  assert.equal(new Map(deriveFlowView(ledger, flow).nodes.map(node => [node.id, node.status])).get('p5-approval'), 'waiting')
})

test('flow loader upgrades legacy subagent/parallelGroup declarations and validates execution groups', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-node-execution-'))
  const flowDir = path.join(root, '.spec', 'flows')
  await mkdir(flowDir, { recursive: true })
  const file = path.join(flowDir, 'legacy.yaml')
  t.after(() => rm(root, { recursive: true, force: true }))

  const legacy = [
    'name: legacy', 'nodes:',
    '  - id: start', '    type: agent',
    '  - id: verify', '    type: subagent', '    dependsOn: [start]', '    parallelGroup: checks',
    '  - id: review', '    type: subagent', '    dependsOn: [start]', '    parallelGroup: checks',
  ].join('\n')
  await writeFile(file, legacy, 'utf8')
  const flow = await loadFlow(root, 'legacy')
  const verify = flow.nodes.find(node => node.id === 'verify')
  assert.equal(verify.type, 'agent')
  assert.deepEqual(verify.execution, { mode: 'subagent', parallel: true, group: 'checks' })
  assert.equal(verify.parallelGroup, undefined)

  const invalid = [
    'name: legacy', 'nodes:',
    '  - id: start', '    type: agent',
    '  - id: other', '    type: agent',
    '  - id: verify', '    type: agent', '    dependsOn: [start]', '    execution: { mode: subagent, parallel: true, group: checks }',
    '  - id: review', '    type: agent', '    dependsOn: [other]', '    execution: { mode: subagent, parallel: true, group: checks }',
  ].join('\n')
  await writeFile(file, invalid, 'utf8')
  await assert.rejects(loadFlow(root, 'legacy'), /必须声明相同的 dependsOn/)
})
