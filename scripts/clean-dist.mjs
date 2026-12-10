import { rmSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputDirectory = resolve(projectRoot, 'dist');

if (dirname(outputDirectory) !== projectRoot || outputDirectory === projectRoot) {
  throw new Error(`拒绝清理项目外的构建目录：${outputDirectory}`);
}

rmSync(outputDirectory, { recursive: true, force: true });
