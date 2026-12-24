import type { DesignContext } from '../documents/design/context.js';
import type { PlainObject } from '../project/config/index.js';

/** Resolve prompt placeholders from flattened flow variables or the merged config tree. */
export function resolvePromptText(context: DesignContext, variables: PlainObject, source: string): string {
  return source.replace(/\{([a-zA-Z_][\w]*(?:\.[a-zA-Z_][\w-]*)*)\}/g, (match, name: string) => {
    if (typeof variables[name] === 'string') return variables[name] as string;
    if (!name.includes('.')) return match;
    let cursor: any = context.config;
    for (const key of name.split('.')) {
      if (!cursor || typeof cursor !== 'object' || !(key in cursor)) return match;
      cursor = cursor[key];
    }
    return typeof cursor === 'string' || typeof cursor === 'number' ? String(cursor) : match;
  });
}
