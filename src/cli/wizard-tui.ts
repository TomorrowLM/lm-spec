import { NavBack, WizardCancel, type WizardIO } from './wizard-engine.js';

/**
 * TTY 自绘向导界面：真实终端下用 raw mode + ANSI 单屏重绘。
 * ← 回上一步（级联失效），→ 或 Enter 确认当前步并前进，↑↓ 选选项，
 * 空格切换多选，Esc 取消整个向导。屏上只画当前步，顶部常驻步骤进度。
 * 按键解析与帧渲染为纯函数，便于脱离终端单测。
 */

export type KeyName = 'up' | 'down' | 'left' | 'right' | 'enter' | 'esc' | 'space' | 'backspace' | 'char';
export interface DecodedKey { name: KeyName; char?: string }

/** 把 stdin 收到的一段字节解析为按键；ANSI 转义序列与裸 ESC 区分开。 */
export function decodeKey(chunk: Buffer): DecodedKey | DecodedKey[] {
  const text = chunk.toString('utf8');
  if (text === '\x1b[A') return { name: 'up' };
  if (text === '\x1b[B') return { name: 'down' };
  if (text === '\x1b[C') return { name: 'right' };
  if (text === '\x1b[D') return { name: 'left' };
  if (text === '\r' || text === '\n') return { name: 'enter' };
  if (text === ' ') return { name: 'space' };
  if (text === '\x7f' || text === '\x08') return { name: 'backspace' };
  if (text === '\x1b') return { name: 'esc' };
  // 控制字符（Ctrl+C 等）与空串忽略；其余按可打印字符处理，可能一次多字符。
  const printable = text.replace(/[\x00-\x1f\x7f]/g, '');
  if (!printable) return [];
  return [...printable].map(char => ({ name: 'char' as const, char }));
}

export interface FrameInput {
  stepIndex: number;
  stepTotal: number;
  title: string;
  question: string;
  lines: string[];
  hint: string;
}

/** 渲染单屏帧文本，返回若干行（不含尾随换行的计数由调用方负责）。 */
export function renderFrame(input: FrameInput): string[] {
  return [
    `步骤 ${input.stepIndex}/${input.stepTotal} · ${input.title}`,
    '',
    input.question,
    ...input.lines,
    '',
    input.hint,
  ];
}

/** 生成选择类帧的选项行：高亮当前项。 */
export function optionLines(options: { label: string; value: string }[], cursor: number, selected?: (value: string) => boolean): string[] {
  return options.map((option, index) => {
    const marker = index === cursor ? '❯' : ' ';
    const checked = selected ? (selected(option.value) ? '[x] ' : '[ ] ') : '';
    return `  ${marker} ${checked}${index + 1}. ${option.label}`;
  });
}

const NAV_HINT = '← 上一步   →/Enter 确认   ↑↓ 选择   Esc 取消';

interface KeyStream { next(): Promise<Buffer>; restore(): void }

function createKeyStream(stdin: NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void }): KeyStream {
  const queue: Buffer[] = [];
  const waiters: ((value: Buffer) => void)[] = [];
  const onData = (chunk: Buffer): void => {
    if (waiters.length) waiters.shift()!(chunk);
    else queue.push(chunk);
  };
  stdin.on('data', onData);
  if (stdin.setRawMode) stdin.setRawMode(true);
  stdin.resume();
  return {
    next: () => new Promise<Buffer>(resolve => { const item = queue.shift(); if (item) resolve(item); else waiters.push(resolve); }),
    restore: () => {
      stdin.off('data', onData);
      if (stdin.setRawMode) stdin.setRawMode(false);
      stdin.pause();
    },
  };
}

/**
 * 单屏绘制器：始终只让「当前活动帧」占据屏幕。
 * - draw：先擦掉上一活动帧（上移并清到屏尾），再写新帧，计数保持，供下一帧继续原地擦除重绘。
 * - clear：擦掉当前活动帧并清零计数，供 log 等直接输出前调用，避免历史步骤堆积。
 * - end：向导结束时在帧下方补一个换行，让 shell 提示符另起一行。
 */
function createPainter(stdout: NodeJS.WriteStream) {
  let lastLines = 0;
  const erase = (): void => { if (lastLines > 0) { stdout.write(`\x1b[${lastLines}A\x1b[0J`); lastLines = 0; } };
  return {
    draw(frame: string[]): void {
      erase();
      stdout.write(`${frame.join('\n')}\n`);
      lastLines = frame.length;
    },
    clear: erase,
    end(): void { if (lastLines > 0) { stdout.write('\n'); lastLines = 0; } },
  };
}

export function createTuiIO(root: string, ioState: { stepIndex: number; stepTotal: number; title: string }): WizardIO & { close(): void } {
  const stream = createKeyStream(process.stdin as NodeJS.ReadStream & { setRawMode?: (mode: boolean) => void });
  const painter = createPainter(process.stdout);
  const readKey = async (): Promise<DecodedKey | DecodedKey[]> => decodeKey(await stream.next());

  // log 直接输出（如提示、预览 JSON）前，先擦掉当前活动帧，保证屏幕上不残留上一个交互步骤。
  const log = (message: string): void => { painter.clear(); process.stdout.write(`${message}\n`); };
  const beginStep = (index: number, total: number, title: string): void => { ioState.stepIndex = index; ioState.stepTotal = total; ioState.title = title; };

  const choose = async (prompt: string, options: { value: string; label: string }[]): Promise<string> => {
    let cursor = 0;
    while (true) {
      painter.draw(renderFrame({ ...ioState, question: prompt, lines: optionLines(options, cursor), hint: NAV_HINT }));
      const key = await readKey();
      const single = Array.isArray(key) ? key[0] : key;
      if (!single) continue;
      if (single.name === 'up') cursor = (cursor - 1 + options.length) % options.length;
      else if (single.name === 'down') cursor = (cursor + 1) % options.length;
      else if (single.name === 'left') throw new NavBack();
      else if (single.name === 'enter' || single.name === 'right') return options[cursor].value;
      else if (single.name === 'esc') throw new WizardCancel();
    }
  };

  // 「全部」是伪选项，用 NUL 前缀哨兵值，避免与 validName 校验过的真实资源名冲突。
  const ALL = '\u0000all';
  const multi = async (label: string, options: string[], defaults: string[]): Promise<string[]> => {
    const chosen = new Set(defaults);
    const rows = [...options.map(name => ({ label: name, value: name })), { label: '全部（all）', value: ALL }];
    const allOn = (): boolean => options.length > 0 && options.every(name => chosen.has(name));
    const isChecked = (value: string): boolean => (value === ALL ? allOn() : chosen.has(value));
    let cursor = 0;
    while (true) {
      painter.draw(renderFrame({ ...ioState, question: `${label}（空格切换，选中「全部」可一键全选或清空，Enter 确认）`, lines: optionLines(rows, cursor, isChecked), hint: NAV_HINT }));
      const key = await readKey();
      const single = Array.isArray(key) ? key[0] : key;
      if (!single) continue;
      if (single.name === 'up') cursor = (cursor - 1 + rows.length) % rows.length;
      else if (single.name === 'down') cursor = (cursor + 1) % rows.length;
      else if (single.name === 'space') {
        const value = rows[cursor].value;
        if (value === ALL) {
          if (allOn()) options.forEach(name => chosen.delete(name));
          else options.forEach(name => chosen.add(name));
        } else if (chosen.has(value)) chosen.delete(value);
        else chosen.add(value);
      }
      else if (single.name === 'left') throw new NavBack();
      else if (single.name === 'enter' || single.name === 'right') return options.filter(name => chosen.has(name));
      else if (single.name === 'esc') throw new WizardCancel();
    }
  };

  const input = async (prompt: string, defaultValue?: string): Promise<string> => {
    let text = '';
    while (true) {
      painter.draw(renderFrame({ ...ioState, question: `${prompt}${defaultValue === undefined ? '' : `（默认 ${defaultValue}）`}`, lines: [`  ${text}█`], hint: '输入后 Enter 确认   ← 上一步   Esc 取消' }));
      const key = await readKey();
      const keys = Array.isArray(key) ? key : [key];
      let done: string | null = null;
      let back = false;
      let cancel = false;
      for (const item of keys) {
        if (item.name === 'enter' || item.name === 'right') { done = text || defaultValue || ''; break; }
        if (item.name === 'left') { back = true; break; }
        if (item.name === 'esc') { cancel = true; break; }
        if (item.name === 'backspace') text = text.slice(0, -1);
        else if (item.name === 'char' && item.char) text += item.char;
      }
      if (cancel) throw new WizardCancel();
      if (back) throw new NavBack();
      if (done !== null) return done;
    }
  };

  const confirm = async (prompt: string): Promise<boolean> => {
    while (true) {
      painter.draw(renderFrame({ ...ioState, question: `${prompt}（y 是 / n 否）`, lines: [], hint: '← 上一步   Esc 取消' }));
      const key = await readKey();
      const single = Array.isArray(key) ? key[0] : key;
      if (!single) continue;
      if (single.name === 'left') throw new NavBack();
      if (single.name === 'esc') throw new WizardCancel();
      if (single.name === 'char' && (single.char === 'y' || single.char === 'Y')) return true;
      if (single.name === 'char' && (single.char === 'n' || single.char === 'N')) return false;
    }
  };

  return { choose, multi, input, confirm, log, beginStep, close: () => { painter.end(); stream.restore(); } };
}
