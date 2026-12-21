import { readFile } from 'node:fs/promises';
import { projectPath } from '../../project/config/index.js';
import { evidencePath, type DesignContext } from '../../documents/design/context.js';
import { taskAttempt } from '../../tasks/state.js';
import type { Ledger } from '../../storage/ledger/types.js';
import { nodeOutputPaths } from './outputs.js';

export interface CheckFinding { level: 'error' | 'warn'; code: string; message: string }

export async function checkDeclaredOutputs(root: string, context: DesignContext, ledger: Ledger, findings: CheckFinding[]): Promise<void> {
  for (const node of context.flow.nodes) {
    if (!node.outputs?.length) continue;
    for (const task of ledger.tasks.filter(item => item.nodeId === node.id && ['completed', 'reviewed'].includes(item.status))) {
      const variables = { nodeId: node.id, taskId: task.id, attempt: String(taskAttempt(task)), nodeEvidence: evidencePath(context, node.id) };
      for (const declared of nodeOutputPaths(context, node, variables)) {
        if (/\{|\}/.test(declared)) { findings.push({ level: 'warn', code: 'L09', message: `节点 ${node.id} 的产出路径含无法解析的占位符：${declared}` }); continue; }
        try {
          if (!(await readFile(await projectPath(root, declared), 'utf8')).trim()) throw new Error('empty');
        } catch (error: any) {
          findings.push({ level: 'warn', code: 'L09', message: `节点 ${node.id} 声明的产出缺失或为空：${declared}${error?.message === 'empty' ? '（内容为空）' : ''}` });
        }
      }
    }
  }

}
