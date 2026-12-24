import test from 'node:test';
import assert from 'node:assert/strict';
import { formatCliOutput } from '../dist/cli/output.js';

test('CLI JSON 输出为 Agent 和管道保持紧凑格式', () => {
  assert.equal(formatCliOutput({ status: 'ready', next: ['design'] }), '{"status":"ready","next":["design"]}');
});

test('交互终端仍保留便于人工阅读的缩进，文本输出不变', () => {
  assert.equal(formatCliOutput({ status: 'ready' }, true), '{\n  "status": "ready"\n}');
  assert.equal(formatCliOutput('plain text', true), 'plain text');
});
