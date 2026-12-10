import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTuiIO } from '../dist/cli/wizard/tui.js';

/**
 * 屏幕仿真：把 TUI 写出的 ANSI 流回放成最终屏幕文本，
 * 用于验证「单屏重绘」——前进到下一步后，上一交互块不得残留在屏幕上。
 */
function simulateScreen(writes) {
  const lines = [''];
  let row = 0;
  let col = 0;
  const text = writes.join('');
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\x1b') {
      const m = /^\x1b\[(\d*)([A-J])/.exec(text.slice(i));
      if (m) {
        i += m[0].length - 1;
        if (m[2] === 'A') row = Math.max(0, row - Number(m[1]));
        else if (m[2] === 'J') { lines.length = row + 1; lines[row] = lines[row].slice(0, col); }
        continue;
      }
      continue;
    }
    if (text[i] === '\n') { row++; while (lines.length <= row) lines.push(''); col = 0; continue; }
    lines[row] = lines[row].slice(0, col) + text[i] + lines[row].slice(col + 1);
    col++;
  }
  return lines.join('\n');
}

/** 用假 stdin/stdout 驱动 createTuiIO，返回最终屏幕与写入收集器。 */
async function withFakeTty(run) {
  const stdin = new EventEmitter();
  stdin.setRawMode = () => {};
  stdin.resume = () => {};
  stdin.pause = () => {};
  const writes = [];
  const stdout = { write: chunk => { writes.push(String(chunk)); return true; } };
  const realIn = process.stdin;
  const realOut = process.stdout;
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });
  try {
    const io = createTuiIO('.', { stepIndex: 1, stepTotal: 2, title: '' });
    await run(io, stdin);
    io.close();
  } finally {
    Object.defineProperty(process, 'stdin', { value: realIn, configurable: true });
    Object.defineProperty(process, 'stdout', { value: realOut, configurable: true });
  }
  return simulateScreen(writes);
}

test('前进到下一步后，屏幕只保留当前步骤、不残留上一交互块', async () => {
  const screen = await withFakeTty(async (io, stdin) => {
    io.beginStep(1, 2, 'Agent 工具');
    const first = io.choose('选择流程模板', [{ value: 'a', label: '通用开发' }, { value: 'b', label: '前端开发' }]);
    stdin.emit('data', Buffer.from('\r'));
    assert.equal(await first, 'a');
    io.beginStep(2, 2, '流程模板');
    const second = io.choose('选择默认流程', [{ value: 'c', label: '默认甲' }]);
    stdin.emit('data', Buffer.from('\r'));
    assert.equal(await second, 'c');
  });
  assert.ok(screen.includes('步骤 2/2 · 流程模板'), '应显示当前步骤');
  assert.ok(screen.includes('选择默认流程'), '应显示当前问题');
  assert.ok(!screen.includes('步骤 1/2'), '不应残留上一进度行');
  assert.ok(!screen.includes('选择流程模板'), '不应残留上一问题');
  assert.ok(!screen.includes('通用开发'), '不应残留上一选项');
});

test('同一步内按键重绘也是原地更新而非堆叠', async () => {
  const screen = await withFakeTty(async (io, stdin) => {
    io.beginStep(1, 1, '流程模板');
    const p = io.choose('选择流程模板', [{ value: 'a', label: '甲' }, { value: 'b', label: '乙' }, { value: 'c', label: '丙' }]);
    stdin.emit('data', Buffer.from('\x1b[B')); // ↓
    stdin.emit('data', Buffer.from('\x1b[B')); // ↓
    stdin.emit('data', Buffer.from('\r'));
    assert.equal(await p, 'c');
  });
  assert.equal(screen.split('\n').filter(line => line.includes('选择流程模板')).length, 1, '问题行只应出现一次');
  assert.ok(screen.includes('❯ 3. 丙'), '最终高亮停在第三项');
});

test('log 输出会替换当前交互块而不是堆在其下方', async () => {
  const screen = await withFakeTty(async (io, stdin) => {
    io.beginStep(1, 2, 'Agent 工具');
    const first = io.multi('选择 Agent', ['copilot', 'codex'], []);
    stdin.emit('data', Buffer.from('\r'));
    assert.deepEqual(await first, []);
    io.log('未选择 Agent 工具；后续可为技能统一选安装位置。');
    io.beginStep(2, 2, '流程模板');
    const second = io.choose('选择流程模板', [{ value: 'a', label: '通用开发' }]);
    stdin.emit('data', Buffer.from('\r'));
    assert.equal(await second, 'a');
  });
  assert.ok(screen.includes('未选择 Agent 工具'), '提示应保留');
  assert.ok(screen.includes('步骤 2/2'), '当前步骤应显示');
  assert.ok(!screen.includes('1. copilot'), '上一交互块的选项不应残留');
});

test('多选支持「全部」：移到末行空格一键全选', async () => {
  let picked;
  const screen = await withFakeTty(async (io, stdin) => {
    io.beginStep(1, 1, 'Agent 工具');
    const running = io.multi('选择 Agent', ['copilot', 'codex'], []);
    stdin.emit('data', Buffer.from('\x1b[B')); // ↓ codex
    stdin.emit('data', Buffer.from('\x1b[B')); // ↓ 全部
    stdin.emit('data', Buffer.from(' ')); // 空格全选
    stdin.emit('data', Buffer.from('\r')); // 确认
    picked = await running;
  });
  assert.deepEqual(picked, ['copilot', 'codex']);
  assert.ok(screen.includes('全部（all）'), '应显示全部选项');
});

test('多选「全部」已全选时再按空格清空', async () => {
  let picked;
  await withFakeTty(async (io, stdin) => {
    io.beginStep(1, 1, 'Agent 工具');
    const running = io.multi('选择 Agent', ['copilot', 'codex'], ['copilot', 'codex']);
    stdin.emit('data', Buffer.from('\x1b[B')); // ↓ codex
    stdin.emit('data', Buffer.from('\x1b[B')); // ↓ 全部
    stdin.emit('data', Buffer.from(' ')); // 已全选 → 清空
    stdin.emit('data', Buffer.from('\r'));
    picked = await running;
  });
  assert.deepEqual(picked, []);
});
