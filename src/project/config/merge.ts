import type { PlainObject } from './index.js';

/** 是否为纯对象（非数组、非 null）。 */
export function isPlain(value: unknown): value is PlainObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * 分层合并：override 的同名键覆盖 base。
 * 对象递归合并，数组与标量整体替换；override 里显式的 null 表示删除该键。
 */
export function deepMerge(base: PlainObject, override: PlainObject): PlainObject {
  const result: PlainObject = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === null) { delete result[key]; continue; }
    if (isPlain(value) && isPlain(result[key])) result[key] = deepMerge(result[key], value);
    else result[key] = value;
  }
  return result;
}

