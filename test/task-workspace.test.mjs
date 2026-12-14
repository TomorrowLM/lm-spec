import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { taskWorkspaceRoot } from '../src/tasks/workspace.ts';

async function createRepository(parent, name) {
  const repository = path.join(parent, name);
  await mkdir(path.join(repository, 'src'), { recursive: true });
  execFileSync('git', ['init', repository], { stdio: 'ignore' });
  return repository;
}

test('任务单个 writeScope 使用其所属 Git 仓库根目录', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-task-workspace-'));
  try {
    const projectRoot = await createRepository(temporaryRoot, 'portal');
    const targetRoot = await createRepository(temporaryRoot, 'target');
    assert.equal(taskWorkspaceRoot(projectRoot, [path.join(targetRoot, 'src')]), targetRoot);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('任务多个 writeScope 属于同一仓库时仍使用共同仓库根目录', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-task-workspace-'));
  try {
    const projectRoot = await createRepository(temporaryRoot, 'portal');
    const targetRoot = await createRepository(temporaryRoot, 'target');
    const sourceRoot = path.join(targetRoot, 'src');
    const docsRoot = path.join(targetRoot, 'docs');
    await mkdir(docsRoot);
    assert.equal(taskWorkspaceRoot(projectRoot, [sourceRoot, docsRoot]), targetRoot);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('任务 writeScope 跨多个仓库时拒绝静默选择错误工作区', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-task-workspace-'));
  try {
    const projectRoot = await createRepository(temporaryRoot, 'portal');
    const firstRoot = await createRepository(temporaryRoot, 'first');
    const secondRoot = await createRepository(temporaryRoot, 'second');
    assert.throws(
      () => taskWorkspaceRoot(projectRoot, [firstRoot, secondRoot]),
      /writeScope 涉及多个 Git 仓库/,
    );
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});

test('任务 writeScope 指向尚未创建的文件时仍解析到所属 Git 仓库', async () => {
  const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'lm-spec-task-workspace-'));
  try {
    const projectRoot = await createRepository(temporaryRoot, 'portal');
    const missingFile = path.join(projectRoot, 'src', 'new-page', 'index.tsx');
    assert.equal(taskWorkspaceRoot(projectRoot, [missingFile]), projectRoot);
  } finally {
    await rm(temporaryRoot, { recursive: true, force: true });
  }
});
