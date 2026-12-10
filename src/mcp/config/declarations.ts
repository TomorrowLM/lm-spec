import type { PlainObject } from '../../project/config/index.js';

/** MCP 声明可写成服务名字符串或包含 server、tools、required 的对象。 */
export function mcpDeclarations(node: PlainObject): { server: string; required: boolean }[] {
  const declarations: { server: string; required: boolean }[] = [];
  for (const item of node.prerequisites?.mcp ?? []) {
    if (typeof item === 'string') { if (item) declarations.push({ server: item, required: false }); continue; }
    if (typeof item?.server === 'string' && item.server) declarations.push({ server: item.server, required: Boolean(item.required) });
  }
  return declarations;
}
