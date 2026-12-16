#!/usr/bin/env node
import { readFile } from 'node:fs/promises';

const commands = ['init', 'setup', 'upgrade', 'change', 'view', 'config', 'doctor', 'serve', 'login', 'clean', 'task', 'bug', 'node', 'flow', 'feature', 'runtime', 'skill', 'catalog', 'agents', 'mcp', 'credentials', 'template', 'hooks'];
const args = process.argv.slice(2);
let command;
for (let index = 0; index < args.length; index++) {
  if (args[index].startsWith('--')) { if (!args[index].includes('=') && args[index + 1] && !args[index + 1].startsWith('--')) index++; continue; }
  if (!args[index].startsWith('-')) { command = args[index]; break; }
}
const usage = `lm-spec — 项目文档与研发流程\n\n命令：\n  ${commands.join('\n  ')}\n\n全局选项：\n  --cwd <目录>       指定工作区，默认当前目录\n\n使用 lm-spec <命令> --help 查看选项。`;
if (args[0] === '--version') {
  try {
    const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    if (typeof metadata.version !== 'string' || !metadata.version) throw new Error('package.json 缺少有效的 version');
    console.log(`lm-spec ${metadata.version}`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else if (args.length === 0 || args[0] === '--help' || args[0] === '-h') {
  console.log(usage);
} else if (!command) {
  console.error(`未知命令：${args[0]}`);
  console.error(usage);
  process.exitCode = 1;
} else if (!commands.includes(command)) {
  console.error(`未知命令：${command}`);
  process.exitCode = 1;
} else {
  try {
    const { main } = await import('../dist/cli/index.js');
    await main(args);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
