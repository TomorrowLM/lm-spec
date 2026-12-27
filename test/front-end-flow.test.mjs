import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadFlow } from '../dist/project/config/flow.js'
import { resolveTemplate } from '../dist/documents/templates/index.js'
import { deriveFlowView } from '../dist/controller/flow-state.js'

test('front-end Phase 2 分摘要、确认、文档；Phase 5 先审查再验收，最后等待确认', async t => {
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

  assert.deepEqual(discovery.interactions.map(i=>i.id),['yunxiaoWorkItemId','figmaReference'])
  assert.deepEqual(discovery.interactions.map(i=>i.when['answers.resources']),['mcp:yunxiao','mcp:figma'])

  assert.equal(summary.outputs, undefined)
  assert.match(summary.instructions, /不生成文档/)
  assert.deepEqual(approval.dependsOn, ['p2-summary'])
  assert.deepEqual(document.dependsOn, ['p2-approval'])
  assert.equal(document.outputs[0].template, 'front-end/feature-design')
  assert.match(document.outputs[0].file, /index\.md$/)

  assert.equal(split.taskSplit, true)
  assert.equal(split.taskTarget, 'p4-implement')
  assert.equal(split.executionModeRequired, undefined)
  assert.equal(split.outputs, undefined)
  assert.match(split.instructions, /每个可独立交付的实现单元作为一项任务/)
  assert.doesNotMatch(split.instructions, /implementation-plan\.md|lm-spec|tasks\.json/)
  assert.doesNotMatch(split.instructions, /lm-spec|tasks\.json|node complete/)
  const designTemplate = await resolveTemplate(root, '.spec/templates', document.outputs[0].template)
  assert.match(designTemplate.content, /本节用于技术评审/)
  assert.match(designTemplate.content, /验收标准/)

  assert.equal(implement.taskExecution, true)
  assert.equal(implement.taskSplit, undefined)
  assert.deepEqual(implement.taskExecutionPolicy.allowed, ['inline', 'subagent'])
  assert.equal(implement.lifecycle.completion.mode, 'all-tasks-reviewed')
  assert.equal(implement.lifecycle.userIntents[0].id, 'task-change')
  assert.match(implement.lifecycle.userIntents[0].trigger, /用户.*提出.*修改要求/)
  assert.deepEqual(implement.lifecycle.userIntents[0].interactions.map(item => item.id), ['changeKind', 'taskIds', 'taskBrief', 'execution'])
  assert.ok(implement.lifecycle.routing.some(item => item.on?.event === 'task-ready' && item.then?.action === 'task.dispatch'))
  assert.ok(implement.lifecycle.routing.some(item => item.on?.event === 'user-intent' && item.then?.action === 'task.rework'))
  assert.ok(implement.lifecycle.routing.some(item => item.on?.event === 'user-intent' && item.then?.action === 'task.create'))
  assert.equal(implement.interactions.find(item => item.id === 'defaultExecution')?.required, true)
  assert.deepEqual(implement.resourceSelection.skills.map(i=>i.name), ['test-driven-development', 'gitnexus'])
  assert.equal(implement.resourceSelection.skills.find(i => i.name === 'test-driven-development')?.required, true)
  assert.deepEqual(implement.resourceSelection.order, ['skill:test-driven-development', 'skill:gitnexus'])
  assert.doesNotMatch(implement.instructions, /请用户选择/)
  assert.match(implement.instructions, /E2E 测试与 UI \/ 交互验收由 p5-verify 执行/)
  assert.doesNotMatch(implement.instructions, /lm-spec|tasks\.json|task submit|task dispatch|CLI/i)
  assert.equal(implement.outputs[0].template, 'front-end/task-result')

  assert.equal(verify.type, 'agent')
  assert.equal(review.type, 'code-check')
  assert.deepEqual(verify.execution, { mode: 'inline' })
  assert.deepEqual(review.execution, { mode: 'subagent' })
  assert.equal(review.outputs, undefined)
  assert.ok(review.lifecycle.routing.some(item => item.when?.['result.status'] === 'failed' && item.then?.target === 'p4-implement'))
  assert.deepEqual(verify.dependsOn, ['p5-review'])
  assert.deepEqual(review.dependsOn, ['p4-implement'])
  assert.deepEqual(flow.nodes.find(node => node.id === 'p5-approval').dependsOn, ['p5-verify'])
  assert.equal(flow.nodes.find(node => node.id === 'p5-approval').interactions.find(item => item.id === 'tasks')?.type, 'multiSelect')
  assert.doesNotMatch(flow.nodes.find(node => node.id === 'p5-approval').instructions, /task|lm-spec|CLI/i)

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
  for (const id of ['p1-discovery', 'p1-approval', 'p2-summary', 'p2-approval', 'p2-document', 'p3-split', 'p4-implement']) {
    const item = ledger.nodes.find(node => node.id === id)
    item.status = id.endsWith('approval') ? 'confirmed' : 'completed'
  }
  const ready = deriveFlowView(ledger, flow)
  const phase5 = new Map(ready.nodes.map(node => [node.id, node.status]))
  assert.equal(phase5.get('p5-verify'), 'pending')
  assert.equal(phase5.get('p5-review'), 'ready')
  assert.equal(phase5.get('p5-approval'), 'pending')
  assert.ok(!ready.nextActions.some(action => action.includes('p5-verify')))
  assert.ok(ready.nextActions.some(action => action.includes('p5-review')))
  assert.ok(ready.nextActions.some(action => action.includes('按节点展示方式')))
  assert.ok(!ready.nextActions.some(action => action.includes('输出原文发到聊天窗')))
  const delivery = flow.nodes.find(node => node.id === 'p6-delivery')
  assert.match(delivery.instructions, /展示本次改动摘要/)
  assert.match(delivery.interactions[0].label, /提交.*需另行明确授权/)
  ledger.nodes.find(node => node.id === 'p5-review').status = 'completed'
  const afterReview = deriveFlowView(ledger, flow)
  const verifyView = afterReview.nodes.find(node => node.id === 'p5-verify')
  assert.equal(verifyView.status, 'ready')
  assert.equal(verifyView.executionMode, 'inline')
  assert.equal(verifyView.parallel, false)
  assert.equal(verifyView.executionGroup, undefined)
  assert.equal(afterReview.nodes.find(node => node.id === 'p5-approval').status, 'pending')
  ledger.nodes.find(node => node.id === 'p5-verify').status = 'completed'
  assert.equal(new Map(deriveFlowView(ledger, flow).nodes.map(node => [node.id, node.status])).get('p5-approval'), 'waiting')
})

test('flow loader rejects old protocol versions and legacy node types/fields', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-node-execution-'))
  const flowDir = path.join(root, '.spec', 'flows')
  await mkdir(flowDir, { recursive: true })
  const file = path.join(flowDir, 'legacy.yaml')
  t.after(() => rm(root, { recursive: true, force: true }))

  await writeFile(file, [
    'version: 1', 'name: legacy', 'nodes:',
    '  - id: start', '    type: agent',
  ].join('\n'), 'utf8')
  await assert.rejects(loadFlow(root, 'legacy'), /只支持 version: 2/)

  await writeFile(file, [
    'version: 2', 'name: legacy', 'nodes:',
    '  - id: approve', '    type: approval',
  ].join('\n'), 'utf8')
  await assert.rejects(loadFlow(root, 'legacy'), /类型无效/)

  await writeFile(file, [
    'version: 2', 'name: legacy', 'nodes:',
    '  - id: start', '    type: agent', '    parallelGroup: checks',
  ].join('\n'), 'utf8')
  await assert.rejects(loadFlow(root, 'legacy'), /不支持旧字段 parallelGroup/)

  for (const field of ['interactions', 'tasks', 'transitions']) {
    await writeFile(file, [
      'version: 2', 'name: legacy', 'nodes:',
      '  - id: start', '    type: agent', `    ${field}: []`,
    ].join('\n'), 'utf8')
    await assert.rejects(loadFlow(root, 'legacy'), new RegExp(`不支持旧字段 ${field}`))
  }
})
