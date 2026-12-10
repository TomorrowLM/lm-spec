import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import type { PlainObject } from './index.js';

export const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

export function object(value: unknown, label: string): PlainObject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${label}必须是对象`);
  return value as PlainObject;
}
export function validName(name: unknown, label: string): asserts name is string {
  if (typeof name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(name) || name === '..') throw new Error(`${label}无效`);
}
export async function projectPath(root: string, relative: string): Promise<string> {
  if (typeof relative !== 'string' || !relative || path.isAbsolute(relative)) throw new Error('路径必须是项目内的相对路径');
  const base = await realpath(root);
  const target = path.resolve(base, relative);
  const lexical = path.relative(base, target);
  if (lexical === '..' || lexical.startsWith(`..${path.sep}`) || path.isAbsolute(lexical)) throw new Error('路径超出项目工作区');
  let ancestor = target;
  while (true) {
    try {
      const physical = await realpath(ancestor);
      const difference = path.relative(base, physical);
      if (difference === '..' || difference.startsWith(`..${path.sep}`) || path.isAbsolute(difference)) throw new Error('路径通过链接超出项目工作区');
      break;
    } catch (error: any) {
      if (error?.code !== 'ENOENT') throw error;
      const next = path.dirname(ancestor);
      if (next === ancestor) throw error;
      ancestor = next;
    }
  }
  return target;
}

export async function readYaml(file: string): Promise<PlainObject> {
  try { return object(parse(await readFile(file, 'utf8'), { uniqueKeys: true }), file); }
  catch (error: any) { throw new Error(`无法读取或解析 ${file}: ${error.message}`, { cause: error }); }
}

