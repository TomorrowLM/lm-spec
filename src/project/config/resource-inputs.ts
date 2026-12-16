import type { PlainObject } from './types.ts';

/** Flatten generic and resource-owned input definitions in the declared execution order. */
export function resourceInputs(selection: PlainObject): PlainObject[] {
  const inputs = Array.isArray(selection.inputs) ? selection.inputs as PlainObject[] : [];
  const resources = new Map<string, PlainObject>();
  for (const item of Array.isArray(selection.skills) ? selection.skills : []) {
    if (typeof item === 'string') resources.set(`skill:${item}`, {});
    else if (item && typeof item === 'object' && !Array.isArray(item)) resources.set(`skill:${(item as PlainObject).name}`, item as PlainObject);
  }
  for (const item of Array.isArray(selection.mcp) ? selection.mcp : []) {
    if (typeof item === 'string') resources.set(`mcp:${item}`, {});
    else if (item && typeof item === 'object' && !Array.isArray(item)) resources.set(`mcp:${(item as PlainObject).server}`, item as PlainObject);
  }
  const order = Array.isArray(selection.order) ? selection.order as string[] : [...resources.keys()];
  const resourceOwned = order.flatMap(ref => {
    const resource = resources.get(ref);
    if (!Array.isArray(resource?.inputs)) return [];
    return (resource.inputs as PlainObject[]).map(input => ({ ...input, whenResourceSelected: input.whenResourceSelected ?? ref }));
  });
  return [...inputs, ...resourceOwned];
}
