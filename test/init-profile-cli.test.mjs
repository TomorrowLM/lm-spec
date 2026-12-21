import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, unlink, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cleanupWorkspace } from './helpers/workspace.mjs';

test('非交互初始化检查全部 VS Code profiles 中的 MCP', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-profile-cli-'));
  try {
    const appdata = path.join(root, 'appdata');
    for (const [profile, name] of [['-464ae2bb', 'figma'], ['other', 'lm-swagger']]) {
      const folder = path.join(appdata, 'Code', 'User', 'profiles', profile);
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'mcp.json'), JSON.stringify({ servers: { [name]: {} } }));
    }
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: appdata, LM_SPEC_SHARED_SKILLS: path.join(root, 'skills'), LM_SPEC_MCP_CONFIG: path.join(root, 'missing.json') };
    const run = spawnSync(process.execPath, [bin, 'init', '--cwd', root, '--flows', 'front-end', '--default-flow', 'front-end', '--skill-install', 'skip', '--preview'], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(run.status, 0, run.stderr);
    const preview = JSON.parse(run.stdout);
    assert.equal(preview.resources.mcps.find(item => item.name === 'figma').missing, false);
    assert.equal(preview.resources.mcps.find(item => item.name === 'lm-swagger').missing, false);
  } finally { await cleanupWorkspace(root); }
});

test('doctor 检查所有 VS Code profiles 中的资源', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-profile-doctor-'));
  try {
    const appdata = path.join(root, 'appdata');
    const selected = path.join(appdata, 'Code', 'User', 'profiles', 'selected');
    const other = path.join(appdata, 'Code', 'User', 'profiles', 'other');
    for (const folder of [selected, other]) {
      await mkdir(folder, { recursive: true });
      await writeFile(path.join(folder, 'mcp.json'), JSON.stringify({ servers: { figma: {} } }));
    }
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: appdata, LM_SPEC_SHARED_SKILLS: path.join(root, 'skills'), LM_SPEC_MCP_CONFIG: path.join(root, 'missing.json') };
    const initialized = spawnSync(process.execPath, [bin, 'init', '--cwd', root, '--flows', 'front-end', '--default-flow', 'front-end', '--skill-install', 'skip'], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(initialized.status, 0, initialized.stderr);
    await writeFile(path.join(selected, 'mcp.json'), JSON.stringify({ servers: {} }));
    await writeFile(path.join(other, 'mcp.json'), JSON.stringify({ servers: {} }));
    const doctor = spawnSync(process.execPath, [bin, 'doctor', '--cwd', root], { env, encoding: 'utf8', timeout: 15000 });
    const report = JSON.parse(doctor.stdout);
    assert.equal(report.resources.mcps.find(item => item.name === 'figma').missing, true);
  } finally { await cleanupWorkspace(root); }
});

test('doctor 展示 config.resources 中未被流程节点单独声明的技能和 MCP', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'lm-spec-config-resources-doctor-'));
  try {
    await mkdir(path.join(root, '.spec'), { recursive: true });
    await mkdir(path.join(root, '.spec', 'flows'), { recursive: true });
    await writeFile(path.join(root, '.spec', 'flows', 'standard.yaml'), 'version: 2\nname: standard\nnodes: [{id: work, type: agent}]\n');
    await mkdir(path.join(root, '.agents', 'skills', 'brainstorming'), { recursive: true });
    await writeFile(path.join(root, '.agents', 'skills', 'brainstorming', 'SKILL.md'), '---\nname: brainstorming\n---\n');
    const sharedSkills = path.join(root, 'shared-skills');
    await mkdir(path.join(sharedSkills, 'lm-spec'), { recursive: true });
    await writeFile(path.join(sharedSkills, 'lm-spec', 'SKILL.md'), '---\nname: lm-spec\n---\n');
    const appdata = path.join(root, 'appdata');
    const profile = path.join(appdata, 'Code', 'User', 'profiles', 'selected');
    await mkdir(profile, { recursive: true });
    await writeFile(path.join(profile, 'mcp.json'), JSON.stringify({ servers: { gitnexus: {} } }));
    await writeFile(path.join(root, '.spec', 'config.yaml'), [
      'version: 2',
      'flows:',
      '  enabled: [standard]',
      '  default: standard',
      'features:',
      '  mode: page',
      'resources:',
      '  skills: [brainstorming]',
      '  mcps: [gitnexus]',
      '  mcpMode: local',
      'flowResources: {}',
      'output:',
      '  root: docs',
      '  features:',
      '    dir: pages',
      '  design:',
      '    dir: design',
      '',
    ].join('\n'));
    await writeFile(path.join(root, '.spec', 'user.yaml'), 'version: 2\n');
    const bin = fileURLToPath(new URL('../bin/lm-spec.js', import.meta.url));
    const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), APPDATA: appdata, LM_SPEC_SHARED_SKILLS: sharedSkills, LM_SPEC_MCP_CONFIG: path.join(root, 'missing.json') };
    const doctor = spawnSync(process.execPath, [bin, 'doctor', '--cwd', root], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(doctor.status, 0, doctor.stderr);
    const report = JSON.parse(doctor.stdout);
    assert.equal(report.resources.skills.find(item => item.name === 'brainstorming')?.missing, false);
    assert.equal(report.resources.skills.find(item => item.name === 'lm-spec')?.missing, false);
    assert.equal(report.resources.mcps.find(item => item.name === 'gitnexus')?.missing, false);

    await unlink(path.join(root, '.agents', 'skills', 'brainstorming', 'SKILL.md'));
    await writeFile(path.join(profile, 'mcp.json'), JSON.stringify({ servers: {} }));
    const missing = spawnSync(process.execPath, [bin, 'doctor', '--cwd', root], { env, encoding: 'utf8', timeout: 15000 });
    assert.equal(missing.status, 1);
    const missingReport = JSON.parse(missing.stdout);
    assert.equal(missingReport.healthy, false);
    assert.equal(missingReport.resources.skills.find(item => item.name === 'brainstorming')?.missing, true);
    assert.equal(missingReport.resources.mcps.find(item => item.name === 'gitnexus')?.missing, true);
    assert.ok(missingReport.issues.some(item => item.code === 'L06' && /brainstorming/.test(item.message)));
    assert.ok(missingReport.issues.some(item => item.code === 'L06' && /gitnexus/.test(item.message)));
  } finally { await cleanupWorkspace(root); }
});
