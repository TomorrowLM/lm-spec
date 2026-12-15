import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

// 每个测试进程使用独立的项目索引，避免碰到真实用户数据和并发锁。
const home = mkdtempSync(path.join(tmpdir(), 'lm-spec-test-home-'));
process.env.LM_SPEC_HOME = home;
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.APPDATA = path.join(home, 'appdata');
process.env.COPILOT_HOME = path.join(home, 'copilot');
process.env.LM_SPEC_SHARED_SKILLS = path.join(home, 'skills');
for (const key of ['CODEX_THREAD_ID', 'DSH_SHELL', 'DSH_AGENT', 'DSH_SESSION_ID', 'VSCODE_AGENT', 'VSCODE_IPC_HOOK_CLI', 'TERM_PROGRAM']) delete process.env[key];
process.on('exit', () => { try { rmSync(home, { recursive: true, force: true }); } catch { /* Windows 上可能仍有句柄 */ } });
