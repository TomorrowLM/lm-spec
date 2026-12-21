import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { loadFlow } from '../dist/project/config/flow.js'
import { resolveTemplate } from '../dist/documents/templates/index.js'
import { applyInit, previewInit } from '../dist/project/init/index.js'
import { upgradeProject } from '../dist/project/upgrade.js'

const config = {
  output: {
    root: 'docs',
    design: { dir: 'bugfix', folder: '{date}-{slug}', entry: 'index.md', results: 'results/{taskId}.md' },
  },
}

test('bugfix 流程分离审查与验收，单 Bug 文档贯穿分析、任务、实现和验证', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-bugfix-flow-'))
  t.after(() => rm(root, { recursive: true, force: true }))

  const flow = await loadFlow(root, 'bugfix', {}, config)
  assert.deepEqual(flow.nodes.map(node => node.id), [
    'bug-analysis', 'bug-approval', 'fix-split', 'fix-implementation', 'fix-review', 'fix-validation', 'fix-approval', 'fix-delivery',
  ])

  const [analysis, approval, split, implementation, review, validation] = flow.nodes
  assert.equal(analysis.type, 'agent')
  assert.equal(analysis.resourceSelection.mode, 'choose')
  assert.deepEqual(analysis.resourceSelection.skills.map(skill => typeof skill === 'string' ? skill : skill.name), ['mcp-exe', 'gitnexus'])
  assert.deepEqual(analysis.resourceSelection.mcp.map(mcp => typeof mcp === 'string' ? mcp : mcp.server), ['yunxiao'])
  assert.deepEqual(analysis.resourceSelection.order, ['skill:mcp-exe', 'mcp:yunxiao', 'skill:gitnexus'])
  assert.equal(analysis.interactions[0].id, 'workItemIds')
  assert.equal(analysis.userInputs[0].when['answers.resources'], 'mcp:yunxiao')
  assert.ok(analysis.prerequisites.skills.includes('gitnexus'))
  assert.ok(analysis.prerequisites.skills.includes('mcp-exe'))
  assert.match(analysis.instructions, /每个 Bug 单独一份文档/)
  assert.match(analysis.instructions, /\{designDir\}\/bugfix\//)
  assert.equal(approval.type, 'human')
  assert.equal(approval.bugApproval, true)
  assert.deepEqual(approval.dependsOn, ['bug-analysis'])

  assert.equal(split.taskSplit, true)
  assert.equal(split.taskTarget, 'fix-implementation')
  assert.equal(split.executionModeRequired, true)
  assert.match(split.instructions, /--bugs/)
  assert.match(split.instructions, /简短/)

  assert.equal(implementation.taskExecution, true)
  assert.deepEqual(implementation.dependsOn, ['fix-split'])
  assert.equal(implementation.outputs, undefined)

  assert.equal(validation.resources.mode, 'all')
  assert.equal(validation.resourceSelection.inputs[0].id, 'validationMode')
  assert.deepEqual(validation.prerequisites.skills, ['verification-before-completion','browser-verification'])
  assert.deepEqual(validation.dependsOn, [review.id])
  assert.deepEqual(validation.resources.items[1].when['answers.validationMode'], ['automatic','mixed'])
  assert.match(validation.instructions, /人工或混合验收/)
  assert.match(validation.instructions, /写回对应 Bug 文档/)

  const bugTemplate = await resolveTemplate(root, '.spec/templates', 'bugfix/bug-record')
  assert.ok(bugTemplate)
  for (const section of ['Bug 现象与复现', '根因分析', '修复方案', 'TDD 记录', '验证证据', 'Review 记录']) {
    assert.ok(bugTemplate.content.includes(section), `Bug 模板缺少章节：${section}`)
  }

  const preview = await previewInit(root, {
    flows: ['bugfix'], defaultFlow: 'bugfix', docsRoot: 'docs',
    agentsMd: 'skip', templates: 'copy',
  })
  assert.ok(preview.files.some(file => file.path === '.spec/templates/bugfix/bug-record.md'))

  const noTemplateInit = await previewInit(root, {
    flows: ['bugfix'], defaultFlow: 'bugfix', docsRoot: 'docs',
    agentsMd: 'skip', templates: 'skip', selectedResources: { skills: [], mcps: [] },
  })
  await applyInit(root, noTemplateInit)
  const upgradePreview = await upgradeProject(root, true)
  assert.ok(upgradePreview.changes.some(change => change.file === '.spec/templates/bugfix/bug-record.md'))
  await upgradeProject(root)
  assert.match(await readFile(path.join(root, '.spec', 'templates', 'bugfix', 'bug-record.md'), 'utf8'), /## TDD 记录/)
})

test('bug add 作为 CLI 命令公开，task add 支持绑定 Bug ID', () => {
  const bin = path.resolve('bin/lm-spec.js')
  const bugHelp = spawnSync(process.execPath, [bin, 'bug', '--help'], { encoding: 'utf8' })
  assert.equal(bugHelp.status, 0, bugHelp.stderr)
  assert.match(bugHelp.stdout, /lm-spec bug add/)
  const taskHelp = spawnSync(process.execPath, [bin, 'task', '--help'], { encoding: 'utf8' })
  assert.equal(taskHelp.status, 0, taskHelp.stderr)
  assert.match(taskHelp.stdout, /--bugs/)
})
