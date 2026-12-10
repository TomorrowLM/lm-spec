import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { loadFlow } from '../dist/project/config/flow.js'
import { resolveTemplate } from '../dist/documents/templates/index.js'

test('front-end 在 p3 拆分并登记 p4 编码任务，p4 只负责执行', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-front-end-flow-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const flow = await loadFlow(root, 'front-end', {}, {
    output: {
      root: 'docs',
      design: { dir: 'design', folder: '{date}-{slug}-design', entry: 'index.md', specDir: 'spec', evidence: 'evidence.md', results: 'results/{taskId}.md' },
      features: { dir: 'features', document: 'README.md', registry: { file: 'registry.md', entry: { title: '', path: '', description: '', design: '' } } },
    },
  })
  const split = flow.nodes.find(node => node.id === 'p3-split')
  const implement = flow.nodes.find(node => node.id === 'p4-implement')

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
})
