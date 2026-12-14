import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';

function resolveScopeWorkspace(root: string, scope: string): string {
  let directory = path.resolve(root, scope);
  // writeScope 经常声明尚未创建的实现文件或目录；从目标向上找到最近
  // 存在的目录，再由 Git 解析仓库根目录。
  while (true) {
    try {
      const stat = statSync(directory);
      if (!stat.isDirectory()) directory = path.dirname(directory);
      break;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
      const parent = path.dirname(directory);
      if (parent === directory) throw new Error(`任务 writeScope 不存在或不可访问：${scope}`);
      directory = parent;
    }
  }

  try {
    const gitRoot = execFileSync('git', ['-C', directory, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return realpathSync(gitRoot);
  } catch {
    try {
      return realpathSync(directory);
    } catch {
      throw new Error(`任务 writeScope 不存在或不可访问：${scope}`);
    }
  }
}

/**
 * 根据任务修改范围选择 Agent 工作区；同一仓库的多个范围合并到仓库根目录。
 * 没有声明范围时沿用 lm-spec 项目根目录，跨仓库任务需要拆分后分别派发。
 */
export function taskWorkspaceRoot(root: string, writeScopes: string[]): string {
  if (writeScopes.length === 0) return path.resolve(root);
  const roots = [...new Set(writeScopes.map(scope => resolveScopeWorkspace(root, scope)))];
  if (roots.length > 1) {
    throw new Error('任务 writeScope 涉及多个 Git 仓库，无法选择单一 Copilot 工作区；请拆分任务后分别派发');
  }
  return roots[0];
}
