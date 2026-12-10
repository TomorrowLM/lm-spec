import test from 'node:test';
import assert from 'node:assert/strict';
import { NavBack, NavGoto, NavSteps, WizardCancel, runSteps, renderProgress } from '../dist/cli/wizard/engine.js';
import { decodeKey, renderFrame, optionLines } from '../dist/cli/wizard/tui.js';

/** 可编程假 io：按脚本顺序返回答案，遇到 nav 指令抛信号；记录提问序列。 */
function fakeIO(script) {
  const asked = [];
  const logs = [];
  const io = {
    asked,
    logs,
    choose: async prompt => { asked.push(prompt); return script[prompt]; },
    input: async prompt => { asked.push(prompt); return script[prompt]; },
    multi: async prompt => { asked.push(prompt); return script[prompt]; },
    confirm: async prompt => { asked.push(prompt); return script[prompt]; },
    log: message => { logs.push(message); },
    beginStep: () => {},
  };
  return io;
}

const simpleSteps = [
  { id: 'a', title: 'A', active: () => true, ask: async io => ({ a: await io.choose('q-a') }) },
  { id: 'b', title: 'B', active: () => true, ask: async io => ({ b: await io.choose('q-b') }) },
  { id: 'c', title: 'C', active: () => true, ask: async io => ({ c: await io.choose('q-c') }) },
];

test('引擎顺序执行并合并每步答案', async () => {
  const io = fakeIO({ 'q-a': '1', 'q-b': '2', 'q-c': '3' });
  const state = await runSteps(simpleSteps, io);
  assert.deepEqual(io.asked, ['q-a', 'q-b', 'q-c']);
  assert.deepEqual(state.values, { a: '1', b: '2', c: '3' });
});

test('NavBack 回退到上一步并级联作废其后答案', async () => {
  // 第 3 步先请求回退一次，重走时第 2 步改答案，再前进到第 3 步正常返回。
  let cAsked = 0;
  const steps = [
    { id: 'a', title: 'A', active: () => true, ask: async io => ({ a: await io.choose('q-a') }) },
    { id: 'b', title: 'B', active: () => true, ask: async io => ({ b: await io.choose('q-b') }) },
    { id: 'c', title: 'C', active: () => true, ask: async io => { cAsked++; if (cAsked === 1) throw new NavBack(); return { c: await io.choose('q-c') }; } },
  ];
  const io = fakeIO({ 'q-a': '1', 'q-b': '2', 'q-c': '3' });
  const state = await runSteps(steps, io);
  assert.deepEqual(state.values, { a: '1', b: '2', c: '3' });
  assert.equal(cAsked, 2);
  // 回退后重新问 b 与 c，a 只问一次（缓存前进不重复问）。
  assert.deepEqual(io.asked, ['q-a', 'q-b', 'q-b', 'q-c']);
});

test('NavGoto 跳到指定步骤并作废其后答案', async () => {
  let cAsked = 0;
  const steps = [
    { id: 'a', title: 'A', active: () => true, ask: async io => ({ a: await io.choose('q-a') }) },
    { id: 'b', title: 'B', active: () => true, ask: async io => ({ b: await io.choose('q-b') }) },
    { id: 'c', title: 'C', active: () => true, ask: async io => { cAsked++; if (cAsked === 1) throw new NavGoto(1); return { c: await io.choose('q-c') }; } },
  ];
  const io = fakeIO({ 'q-a': '1', 'q-b': '2', 'q-c': '3' });
  const state = await runSteps(steps, io);
  assert.deepEqual(state.values, { a: '1', b: '2', c: '3' });
  // 首次 c 抛 goto 前未提问，回退到 a 后 a、b 重问，c 第二次才问 q-c。
  assert.deepEqual(io.asked, ['q-a', 'q-b', 'q-a', 'q-b', 'q-c']);
});

test('committed 后禁止回退到写盘点之前的步骤', async () => {
  let cAsked = 0;
  const steps = [
    { id: 'a', title: 'A', active: () => true, ask: async io => ({ a: await io.choose('q-a') }) },
    { id: 'setup', title: 'Setup', active: () => true, commit: true, ask: async () => ({}) },
    { id: 'c', title: 'C', active: () => true, ask: async io => { cAsked++; if (cAsked === 1) throw new NavGoto(1); return { c: await io.choose('q-c') }; } },
  ];
  const io = fakeIO({ 'q-a': '1', 'q-c': '3' });
  const state = await runSteps(steps, io);
  // goto 1 被拒绝：a 只问一次，引擎在 c 处提示无法回退后继续。
  assert.equal(state.values.a, '1');
  assert.equal(state.values.c, '3');
  assert.equal(cAsked, 2);
  assert.ok(io.logs.some(line => /无法回退/.test(line)));
});

test('未激活步骤跳过且不计入进度分母', async () => {
  const steps = [
    { id: 'a', title: 'A', active: () => true, ask: async io => ({ a: await io.choose('q-a') }) },
    { id: 'skip', title: 'S', active: () => false, ask: async () => ({}) },
    { id: 'c', title: 'C', active: () => true, ask: async io => ({ c: await io.choose('q-c') }) },
  ];
  const io = fakeIO({ 'q-a': '1', 'q-c': '3' });
  const state = await runSteps(steps, io);
  assert.deepEqual(io.asked, ['q-a', 'q-c']);
  assert.equal(state.values.skip, undefined);
});

test('NavSteps 渲染进度后继续当前步骤', async () => {
  let cAsked = 0;
  const steps = [
    { id: 'a', title: 'A', active: () => true, ask: async io => ({ a: await io.choose('q-a') }) },
    { id: 'c', title: 'C', active: () => true, ask: async io => { cAsked++; if (cAsked === 1) throw new NavSteps(); return { c: await io.choose('q-c') }; } },
  ];
  const io = fakeIO({ 'q-a': '1', 'q-c': '3' });
  const state = await runSteps(steps, io);
  assert.equal(state.values.c, '3');
  assert.ok(io.logs.some(line => /1\. A/.test(line)));
});

test('renderProgress 标记当前步与已答步', () => {
  const state = { values: { a: '1' }, answered: new Set(['a']), committed: false, derived: {} };
  const lines = renderProgress(simpleSteps, state, 0);
  assert.equal(lines[0], '▶ 1. A');
  assert.equal(lines[1], '· 2. B');
});

test('decodeKey 解析方向键、回车、空格与可打印字符', () => {
  assert.deepEqual(decodeKey(Buffer.from('\x1b[A')), { name: 'up' });
  assert.deepEqual(decodeKey(Buffer.from('\x1b[D')), { name: 'left' });
  assert.deepEqual(decodeKey(Buffer.from('\r')), { name: 'enter' });
  assert.deepEqual(decodeKey(Buffer.from(' ')), { name: 'space' });
  assert.deepEqual(decodeKey(Buffer.from('\x1b')), { name: 'esc' });
  assert.deepEqual(decodeKey(Buffer.from('ab')), [{ name: 'char', char: 'a' }, { name: 'char', char: 'b' }]);
});

test('renderFrame 与 optionLines 生成单屏帧', () => {
  const frame = renderFrame({ stepIndex: 2, stepTotal: 5, title: '流程', question: '选一个', lines: ['  ❯ 1. a'], hint: 'hint' });
  assert.equal(frame[0], '步骤 2/5 · 流程');
  assert.ok(frame.includes('选一个'));
  const options = optionLines([{ label: '甲', value: 'a' }, { label: '乙', value: 'b' }], 1);
  assert.equal(options[0], '    1. 甲');
  assert.equal(options[1], '  ❯ 2. 乙');
});

test('WizardCancel 由引擎原样抛出供上层捕获', async () => {
  const steps = [{ id: 'a', title: 'A', active: () => true, ask: async () => { throw new WizardCancel(); } }];
  await assert.rejects(() => runSteps(steps, fakeIO({})), WizardCancel);
});
