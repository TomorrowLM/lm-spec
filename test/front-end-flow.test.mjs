import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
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
      design: { dir: 'design', folder: '{date}-{slug}-design', entry: 'index.md', specDir: 'spec', evidence: 'evidence.md', results: 'results/{taskId}.md' },
      features: { dir: 'features', document: 'README.md', registry: { file: 'registry.md', entry: { title: '', path: '', description: '', design: '' } } },
    },
  })
  const summary = flow.nodes.find(node => node.id === 'p2-summary')
  const approval = flow.nodes.find(node => node.id === 'p2-approval')
  const document = flow.nodes.find(node => node.id === 'p2-document')
  const split = flow.nodes.find(node => node.id === 'p3-split')
  const implement = flow.nodes.find(node => node.id === 'p4-implement')
  const verify = flow.nodes.find(node => node.id === 'p5-verify')
  const review = flow.nodes.find(node => node.id === 'p5-review')

  assert.equal(summary.outputs, undefined)
  assert.match(summary.instructions, /不生成文档/)
  assert.deepEqual(approval.dependsOn, ['p2-summary'])
  assert.deepEqual(document.dependsOn, ['p2-approval'])
  assert.equal(document.outputs[0].template, 'front-end/feature-design')
  assert.match(document.outputs[0].file, /index\.md$/)

  assert.equal(split.taskSplit, true)
  assert.equal(split.taskTarget, 'p4-implement')
  assert.equal(split.executionModeRequired, true)
  assert.equal(split.outputs[0].template, 'front-end/implementation-plan')
  assert.match(split.outputs[0].file, /spec[\\/]implementation-plan\.md$/)
  const planTemplate = await resolveTemplate(root, '.spec/templates', split.outputs[0].template)
  assert.match(planTemplate?.source ?? '', /lm-spec 内置 front-end\/implementation-plan\.md/)
  assert.match(planTemplate.content, /正式任务清单/)
  assert.match(split.instructions, /lm-spec task add p3-split.*--mode/)
  assert.match(split.instructions, /lm-spec node complete p3-split/)

  assert.equal(implement.taskExecution, true)
  assert.equal(implement.taskSplit, undefined)
  assert.doesNotMatch(implement.instructions, /请用户选择|task add/)
  assert.match(implement.instructions, /只执行.*已登记/)
  assert.equal(implement.outputs[0].template, 'front-end/task-result')

  assert.equal(verify.type, 'subagent')
  assert.equal(review.type, 'subagent')
  assert.equal(verify.parallelGroup, 'p5-checks')
  assert.equal(review.parallelGroup, 'p5-checks')
  assert.deepEqual(verify.dependsOn, ['p4-merge-check'])
  assert.deepEqual(review.dependsOn, ['p4-merge-check'])
  assert.deepEqual(flow.nodes.find(node => node.id === 'p5-approval').dependsOn, ['p5-verify', 'p5-review'])

  const ledger = {
    nodes: flow.nodes.map(node => ({ id: node.id, type: node.type, status: 'pending', dependsOn: node.dependsOn ?? [] })),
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
  assert.equal(phase5.get('p5-verify'), 'ready')
  assert.equal(phase5.get('p5-review'), 'ready')
  assert.equal(phase5.get('p5-approval'), 'pending')
  assert.match(ready.nodes.find(node => node.id === 'p5-verify').hint, /并行组 p5-checks.*代码审查/)
  assert.ok(ready.nextActions.some(action => action.includes('p5-verify')))
  assert.ok(ready.nextActions.some(action => action.includes('p5-review')))
  ledger.nodes.find(node => node.id === 'p5-verify').status = 'completed'
  assert.equal(new Map(deriveFlowView(ledger, flow).nodes.map(node => [node.id, node.status])).get('p5-approval'), 'pending')
  ledger.nodes.find(node => node.id === 'p5-review').status = 'completed'
  assert.equal(new Map(deriveFlowView(ledger, flow).nodes.map(node => [node.id, node.status])).get('p5-approval'), 'waiting')
})
