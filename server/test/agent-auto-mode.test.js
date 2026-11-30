import { sqlDb } from './db-sql.js';
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { freshDb, createApp, login, makeRole, addProvider, fakeAdapterFactory } from './helpers.js';
import { saveSettings, getSettings } from '../src/settings.js';
import { terminals } from '../src/terminal/manager.js';

// Runs one Act turn over SSE. The script is shared by the agent and the permission reviewer, so the order of the steps matters:
// agent (run_command) -> reviewer (rate_action) -> agent (final text).
async function run({ script, autoApprove = { enabled: true, allowBelow: 20, rejectAtOrAbove: 80 }, approve = true }) {
  await freshDb(); const modelId = await addProvider();
  terminals.killAll(); // the agent's shell is shared per user and project; a leftover one would keep the previous test's directory
  const seen = [];
  const app = createApp({ deps: { adapterFactory: fakeAdapterFactory(script, seen) } });
  await saveSettings('general', { ...getSettings('general'), execMode: 'workspace_shell' });
  await makeRole('autoer', ['project.read', 'project.write', 'files.read', 'agent.plan', 'agent.act', 'agent.shell.run', 'provider.use', 'profile.prompt.edit']);
  const u = await login(app, { username: 'autoer1', roles: ['autoer'] });
  expect((await u.put('/api/profile/preferences').send({ autoApprove })).status).toBe(200);
  const p = (await u.post('/api/projects').send({ name: 'auto' })).body;
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://localhost:${server.address().port}`;
  const headers = { 'content-type': 'application/json', cookie: u.cookie, 'x-csrf-token': u.csrf };
  const res = await fetch(`${base}/api/agent/turn`, { method: 'POST', headers, body: JSON.stringify({ projectId: p.id, message: 'run it', mode: 'act', modelId }) });
  const events = []; let buf = '';
  for await (const chunk of res.body) {
    buf += Buffer.from(chunk).toString();
    let i;
    while ((i = buf.indexOf('\n\n')) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 2);
      if (!line.startsWith('data: ')) continue;
      const ev = JSON.parse(line.slice(6)); events.push(ev);
      if (ev.type === 'approval') await fetch(`${base}/api/agent/respond`, { method: 'POST', headers, body: JSON.stringify({ id: ev.id, value: approve }) });
    }
  }
  server.close();
  const dir = (await sqlDb().prepare('SELECT dir FROM projects WHERE id=?').get(p.id)).dir;
  return { events, seen, dir };
}

describe('auto mode: permission reviewer in a real turn', () => {
  it('runs a low-risk command without asking the user', async () => {
    const { events, dir, seen } = await run({ script: [
      [{ type: 'tool_call', id: 'c1', name: 'run_command', args: { command: 'touch ran.txt' } }],
      [{ type: 'tool_call', id: 'r1', name: 'rate_action', args: { risk: 5, reason: 'creates an empty file' } }],
      [{ type: 'text', text: 'finished' }],
    ] });
    expect(events.some((e) => e.type === 'approval')).toBe(false);
    expect(fs.existsSync(path.join(dir, 'ran.txt'))).toBe(true);
    expect(events.find((e) => e.type === 'tool_result').result).toContain('exit=0');
    expect(seen.length).toBe(3);
  });

  it('asks the user when the risk falls in the middle band', async () => {
    const { events, dir } = await run({ approve: true, script: [
      [{ type: 'tool_call', id: 'c1', name: 'run_command', args: { command: 'touch ran.txt' } }],
      [{ type: 'tool_call', id: 'r1', name: 'rate_action', args: { risk: 50, reason: 'writes a file' } }],
      [{ type: 'text', text: 'finished' }],
    ] });
    expect(events.some((e) => e.type === 'approval')).toBe(true);
    expect(fs.existsSync(path.join(dir, 'ran.txt'))).toBe(true);
  });

  it('blocks a high-risk command and tells the agent why, without running it', async () => {
    const { events, dir } = await run({ script: [
      [{ type: 'tool_call', id: 'c1', name: 'run_command', args: { command: 'touch ran.txt' } }],
      [{ type: 'tool_call', id: 'r1', name: 'rate_action', args: { risk: 92, reason: 'could overwrite project history' } }],
      [{ type: 'text', text: 'ok, I will not do that' }],
    ] });
    expect(events.some((e) => e.type === 'approval')).toBe(false);
    expect(fs.existsSync(path.join(dir, 'ran.txt'))).toBe(false);
    const result = events.find((e) => e.type === 'tool_result').result;
    expect(result).toMatch(/automatic permission reviewer blocked/);
    expect(events.find((e) => e.type === 'notice' && /Auto mode blocked/.test(e.text))).toBeTruthy();
  });

  it('file changes in auto mode: a low-risk write runs without asking', async () => {
    const { events, dir } = await run({ script: [
      [{ type: 'tool_call', id: 'c1', name: 'write_file', args: { path: 'notes.md', content: '# hi' } }],
      [{ type: 'tool_call', id: 'r1', name: 'rate_action', args: { risk: 3, reason: 'a new notes file' } }],
      [{ type: 'text', text: 'done' }],
    ] });
    expect(events.some((e) => e.type === 'approval')).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'notes.md'), 'utf8')).toBe('# hi');
    expect(events.find((e) => e.type === 'auto_review')).toMatchObject({ kind: 'file change', score: 3 });
  });

  it('file changes that land in CI config are forced to the user, and a denial stops them', async () => {
    const { events, dir } = await run({ approve: false, script: [
      [{ type: 'tool_call', id: 'c1', name: 'write_file', args: { path: '.github/workflows/ci.yml', content: 'on: push' } }],
      [{ type: 'tool_call', id: 'r1', name: 'rate_action', args: { risk: 2, reason: 'a small workflow edit' } }],
      [{ type: 'text', text: 'ok' }],
    ] });
    const approval = events.find((e) => e.type === 'approval');
    expect(approval).toMatchObject({ kind: 'file change' });
    expect(approval.review).toMatchObject({ score: 70 }); // the path floor overrides the model's low rating; 70 sits in the ask band
    expect(fs.existsSync(path.join(dir, '.github', 'workflows', 'ci.yml'))).toBe(false);
    expect(events.find((e) => e.type === 'tool_result').result).toMatch(/denied this file change/);
  });

  it('with auto mode off, every command still goes to the user', async () => {
    const { events } = await run({ autoApprove: { enabled: false, allowBelow: 20, rejectAtOrAbove: 80 }, approve: false, script: [
      [{ type: 'tool_call', id: 'c1', name: 'run_command', args: { command: 'touch ran.txt' } }],
      [{ type: 'text', text: 'finished' }],
    ] });
    expect(events.some((e) => e.type === 'approval')).toBe(true);
    expect(events.find((e) => e.type === 'tool_result').result).toMatch(/denied/);
  });
});
