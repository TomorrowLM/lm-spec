import path from 'node:path';
import type { PlainObject } from '../../project/config/index.js';
import { nodeVariables, evidencePath, expandPlaceholders, type DesignContext } from '../../documents/design/context.js';
import { validTemplateId } from '../../documents/templates/index.js';

export function nodeOutputPaths(context: DesignContext, node: PlainObject, extra: PlainObject = {}): string[] {
  return nodeOutputSpecs(context, node, extra).map(item => item.file);
}

/** Replace the configured output design prefix with the concrete directory of the active design. */
function bindOutputFileToDesign(context: DesignContext, file: string): string {
  const prefix = path.posix.join(
    context.config.output.root,
    context.config.output.design.dir,
    context.config.output.design.folder ?? '{date}-{slug}-design',
  ).replace(/\\/g, '/');
  const normalized = file.replace(/\\/g, '/');
  if (normalized === prefix) return context.designRef;
  if (normalized.startsWith(`${prefix}/`)) {
    return path.posix.join(context.designRef, normalized.slice(prefix.length + 1));
  }
  return normalized;
}

/** 节点声明的输出路径与套用的模板 ID；模板 ID 供 dispatch 在简报里附上文档骨架。 */
export function nodeOutputSpecs(context: DesignContext, node: PlainObject, extra: PlainObject = {}): { file: string; template?: string }[] {
  const variables = nodeVariables(context, { ...extra, nodeId: node.id, nodeEvidence: evidencePath(context, node.id) });
  const specs: { file: string; template?: string }[] = (node.outputs ?? []).map((output: PlainObject) => {
    if (!output || typeof output !== 'object' || Array.isArray(output)) throw new Error(`节点 ${node.id} 的 outputs 每项必须是对象`);
    const template = output.file;
    if (typeof template !== 'string' || !template.trim()) throw new Error(`节点 ${node.id} 的 outputs 缺少 file`);
    const declared = output.template;
    if (declared !== undefined && typeof declared !== 'string') throw new Error(`节点 ${node.id} 的 outputs.template 必须是字符串`);
    if (declared !== undefined) validTemplateId(declared, `节点 ${node.id} 的 outputs.template`);
    const boundFile = bindOutputFileToDesign(context, template);
    return { file: expandPlaceholders(boundFile, variables, `节点 ${node.id} 的输出文件`), ...(declared ? { template: declared } : {}) };
  });
  return specs;
}
