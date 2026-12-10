import { createInterface } from 'node:readline';
import { validName } from '../../project/config/index.js';
import { NavBack, NavGoto, NavSteps, type WizardIO } from './engine.js';

/**
 * 文本行向导界面：非 TTY（管道、CI、测试）使用，语义与改造前的线性提问完全一致，
 * 保证现有按行喂输入的测试不受影响。额外在输入处识别 back / goto N / steps 三个保留词
 * 抛出导航信号；这些词在解析成选项名之前拦截，正常选项输入路径不变。
 */
export function createTextIO(): WizardIO & { close(): void } {
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
  const iterator = lines[Symbol.asyncIterator]();
  const log = (message: string): void => { process.stdout.write(`${message}\n`); };

  const readRaw = async (): Promise<string> => {
    const next = await iterator.next();
    if (next.done) throw new Error('输入已结束，初始化未确认');
    return String(next.value).trim();
  };

  const input = async (prompt: string, defaultValue?: string): Promise<string> => {
    process.stdout.write(`${prompt}${defaultValue === undefined ? '' : ` [${defaultValue}]`}：`);
    const raw = await readRaw();
    const lower = raw.toLowerCase();
    if (lower === 'back') throw new NavBack();
    if (lower === 'steps') throw new NavSteps();
    const goto = /^(?:goto|go)\s+(\d+)$/.exec(lower);
    if (goto) throw new NavGoto(Number(goto[1]));
    return raw || defaultValue || '';
  };

  const choose = async (prompt: string, options: { value: string; label: string }[]): Promise<string> => {
    log(`\n${prompt}`);
    options.forEach((option, index) => log(`  ${index + 1}. ${option.label} (${option.value})`));
    while (true) {
      const choice = await input('请输入编号或名称', options[0].value);
      const found = options.find((item, index) => item.value === choice || String(index + 1) === choice);
      if (found) return found.value;
      log('输入无效，请重新选择。');
    }
  };

  const confirm = async (prompt: string): Promise<boolean> => {
    while (true) {
      const answer = (await input(`${prompt} (yes/no)`, 'no')).toLowerCase();
      if (['yes', 'y', '是'].includes(answer)) return true;
      if (['no', 'n', '否'].includes(answer)) return false;
      log('请输入 yes 或 no。');
    }
  };

  const multi = async (label: string, options: string[], defaults: string[]): Promise<string[]> => {
    log(`\n${label}（输入编号或名称，多个用逗号分隔；可输入清单外的名称，后续检测；all 全选，none 不选择；回车使用推荐项）`);
    options.forEach((name, index) => log(`  ${index + 1}. ${name}${defaults.includes(name) ? ' [推荐]' : ''}`));
    while (true) {
      const answer = await input('选择');
      if (!answer) return defaults;
      if (answer.toLowerCase() === 'none') return [];
      if (answer.toLowerCase() === 'all') return options;
      const selected: string[] = [];
      let valid = true;
      for (const item of answer.split(/[,，]/).map(value => value.trim()).filter(Boolean)) {
        const name = /^\d+$/.test(item) ? options[Number(item) - 1] : item;
        if (!name) { valid = false; break; }
        try { validName(name, '资源名称'); } catch { valid = false; break; }
        if (!selected.includes(name)) selected.push(name);
      }
      if (valid) return selected;
      log('包含未知资源，请重新选择。');
    }
  };

  // 文本模式逐行提问，无需步骤进度条；beginStep 留空满足引擎接口。
  return { input, choose, confirm, multi, log, beginStep: () => {}, close: () => lines.close() };
}
