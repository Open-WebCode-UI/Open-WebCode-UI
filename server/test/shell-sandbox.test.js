import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { config } from '../src/config.js';
import { confine, sandboxKind } from '../src/terminal/sandbox.js';

// Runs a shell command the way the agent's shell does: confined, with the project folder as its working directory.
const shell = (cmd, cwd) => {
  const c = confine('/bin/sh', ['-c', cmd], cwd);
  const r = spawnSync(c.file, c.args, { cwd, encoding: 'utf8' });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
};

const kind = sandboxKind();
const describeIfSandboxed = kind === 'none' ? describe.skip : describe;

describeIfSandboxed(`shell sandbox (${kind})`, () => {
  let base, dataDir, proj, savedDataDir;
  beforeAll(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-sbx-'));
    savedDataDir = config.dataDir;
    dataDir = path.join(base, 'data');
    config.dataDir = dataDir; // the sandbox denies this folder, so it must be the one the server would use
    proj = path.join(dataDir, 'workspaces', '1', 'proj');
    fs.mkdirSync(proj, { recursive: true });
    fs.mkdirSync(path.join(dataDir, 'workspaces', '2', 'other'), { recursive: true });
    fs.writeFileSync(path.join(dataDir, '.encryption-key'), 'SECRET-KEY');
    fs.writeFileSync(path.join(dataDir, 'workspaces', '2', 'other', 'their.txt'), 'theirs');
    fs.writeFileSync(path.join(proj, 'mine.txt'), 'hello');
  });
  afterAll(() => { config.dataDir = savedDataDir; fs.rmSync(base, { recursive: true, force: true }); });

  it('can read and write inside the project folder', () => {
    expect(shell('cat mine.txt', proj).out).toContain('hello');
    expect(shell('echo new > created.txt && cat created.txt', proj).out).toContain('new');
    expect(fs.readFileSync(path.join(proj, 'created.txt'), 'utf8')).toContain('new');
  });

  it('cannot read the encryption key in the data directory', () => {
    const r = shell(`cat ${dataDir}/.encryption-key`, proj);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain('SECRET-KEY');
  });

  it('cannot list the data directory or read another user\'s workspace', () => {
    expect(shell(`ls ${dataDir}`, proj).code).not.toBe(0);
    const r = shell(`cat ${dataDir}/workspaces/2/other/their.txt`, proj);
    expect(r.code).not.toBe(0);
    expect(r.out).not.toContain('theirs');
  });

  it('cannot read the server\'s own .env (repository root)', () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../..');
    fs.writeFileSync(path.join(repoRoot, '.env'), 'SESSION=shh');
    try {
      const r = shell(`cat ${repoRoot}/.env`, proj);
      expect(r.code).not.toBe(0);
      expect(r.out).not.toContain('shh');
    } finally { fs.rmSync(path.join(repoRoot, '.env'), { force: true }); }
  });

  it('cannot change the project\'s Git config or hooks, which name programs Git would run, but can write its files', () => {
    spawnSync('git', ['init', '-q', proj]);
    expect(shell('echo x >> .git/config', proj).code).not.toBe(0);
    expect(shell('mkdir -p .git/hooks && echo x > .git/hooks/pre-commit', proj).code).not.toBe(0);
    expect(shell('echo ok > notes.txt', proj).code).toBe(0);
  });

  it('cannot write outside the project folder (home directory)', () => {
    const target = path.join(os.homedir(), `shell-sbx-test-${process.pid}`);
    const r = shell(`echo x > ${target}`, proj);
    expect(r.code).not.toBe(0);
    expect(fs.existsSync(target)).toBe(false);
  });
});

describe('shell sandbox availability', () => {
  it('refuses to start a shell when no sandbox exists and no override is set', () => {
    if (kind !== 'none') return; // only meaningful where there is no sandbox
    const saved = process.env.SHELL_UNSANDBOXED; delete process.env.SHELL_UNSANDBOXED;
    try { expect(() => confine('/bin/sh', [], os.tmpdir())).toThrow(/sandbox/); } finally { if (saved !== undefined) process.env.SHELL_UNSANDBOXED = saved; }
  });
});
