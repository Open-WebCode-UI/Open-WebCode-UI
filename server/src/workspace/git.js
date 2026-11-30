import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { config } from '../config.js';
import { confine } from '../terminal/sandbox.js';
import { HttpError } from '../http.js';

// Git run on behalf of a user against a project directory. A project's Git settings are untrusted: they can come from an uploaded zip,
// a cloned repository, or an edit by the user or the agent, and several keys name programs Git will run (core.fsmonitor, core.hooksPath,
// diff.external, credential helpers, filter drivers, aliases with "!", ...). Known CVEs in this class ran commands on the host just from
// opening a repository (see the OWASP AI Agent Security cheat sheet, "Running Git in repository-controlled workspaces").
//
// So every user-facing Git operation here:
//   1. REFUSES a repository whose config files (the top-level one, any nested repository, bare-style directories) set such a key;
//   2. runs with the safe values set through the environment (above the repository's own config, which cannot override them);
//   3. runs inside the same sandbox as the agent's shell, so even a missed key cannot read the server's data or write the repo's config/hooks;
//   4. scrubs the environment (no server secrets, no system or global config) and passes a token only as an HTTP header.
export const OVERRIDES = {
  'core.fsmonitor': 'false', 'core.hooksPath': '/dev/null', 'core.pager': 'cat', 'core.editor': 'true', 'core.askPass': '',
  'credential.helper': '', 'diff.external': '', 'protocol.ext.allow': 'never', 'protocol.file.allow': 'never',
  'safe.bareRepository': 'explicit', 'log.showSignature': 'false', 'core.sshCommand': 'false',
};
const HARDEN = ['--no-pager', '--no-optional-locks'];
const TIMEOUT_MS = 120_000, OUT_CAP = 4_000_000;

// Keys whose presence means a repository would make Git run something, or load more config from elsewhere.
const DANGEROUS = /^(core\.(fsmonitor|hookspath|pager|editor|askpass|sshcommand|gitproxy|worktree)|diff\.external|diff\..+\.(textconv|command)|filter\..+\.(clean|smudge|process)|credential\.|gpg\..*program|alias\.|include\.|includeif\.|protocol\.|url\..+\.insteadof|uploadpack\.packobjectshook|receive\.|sequence\.editor|pager\.|interactive\.difffilter|difftool\.|mergetool\.|merge\..+\.driver)/i;

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };

// Every Git configuration file a directory tree contains: the top-level repository's, nested repositories', and bare-style repositories'.
function configFiles(root) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 4 || found.length > 500) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const names = new Set(entries.map((e) => e.name));
    if (names.has('.git') && isDir(path.join(dir, '.git'))) found.push(path.join(dir, '.git', 'config'));
    if (names.has('HEAD') && names.has('objects') && names.has('config') && !names.has('.git')) found.push(path.join(dir, 'config'));
    for (const e of entries) if (e.isDirectory() && e.name !== 'node_modules' && e.name !== '.git') walk(path.join(dir, e.name), depth + 1);
  };
  walk(root, 0);
  return found.filter((f) => fs.existsSync(f));
}

// The dangerous keys set in a repository's config files: [{ file, key }]. Reading config never runs anything, and this reads the files only.
export function repoProblems(dir) {
  if (!dir || !fs.existsSync(dir)) return [];
  const problems = [];
  for (const file of configFiles(dir)) {
    let out = '';
    try {
      out = execFileSync('git', ['config', '--file', file, '--null', '--list'], { env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', HOME: path.join(config.dataDir, 'git-home') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch { problems.push({ file, key: '(unreadable config)' }); continue; }
    for (const item of out.split('\0')) {
      const key = item.split('\n')[0];
      if (key && DANGEROUS.test(key)) problems.push({ file, key });
    }
  }
  return problems;
}

// Refuses a repository whose settings would run programs. The message names the keys and files so the user can fix them.
export function assertSafeRepo(dir) {
  const problems = repoProblems(dir);
  if (!problems.length) return;
  const keys = [...new Set(problems.map((p) => p.key))].join(', ');
  const files = [...new Set(problems.map((p) => path.relative(dir, p.file) || p.file))].join(', ');
  throw new HttpError(409, 'unsafe_repository', { message: `This project's Git settings name programs that Git would run (${keys}), in ${files}. Remove those lines and try again.` });
}

const env = (token) => {
  const home = path.join(config.dataDir, 'git-home');
  fs.mkdirSync(home, { recursive: true });
  const entries = Object.entries(OVERRIDES);
  if (token) entries.push(['http.extraHeader', `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`]);
  const cfg = { GIT_CONFIG_COUNT: String(entries.length) };
  entries.forEach(([k, v], i) => { cfg[`GIT_CONFIG_KEY_${i}`] = k; cfg[`GIT_CONFIG_VALUE_${i}`] = v; });
  return { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: home, GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', LANG: 'C.UTF-8', ...cfg };
};

export class GitError extends Error {
  constructor(message, code) { super(message); this.name = 'GitError'; this.code = code; }
}

// Runs git with args in `cwd` (default: dir), inside the sandbox. `dir` is checked for unsafe settings first unless confined is false
// (used only for `git init`, which creates a repository with no settings of its own). Returns stdout; throws GitError on failure.
export function runGit(dir, args, { token, cwd, confined = true, identity } = {}) {
  if (confined && dir) assertSafeRepo(dir);
  const work = cwd ?? dir;
  const id = identity ? ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`] : [];
  const argv = [...HARDEN, ...id, ...args];
  const c = confined ? confine('git', argv, work) : { file: 'git', args: argv };
  const scrub = (s) => (token ? String(s).split(token).join('***') : String(s));
  return new Promise((resolve, reject) => {
    const child = spawn(c.file, c.args, { cwd: work, env: env(token), stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), TIMEOUT_MS);
    child.stdout.on('data', (d) => { if (out.length < OUT_CAP) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 20_000) err += d; });
    child.on('error', (e) => { clearTimeout(timer); reject(new GitError(scrub(e.message), 'spawn')); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new GitError(scrub(err.trim() || `git exited with ${code}`).slice(0, 400), 'failed'));
    });
  });
}

// Porcelain status: branch, ahead count, and changed files (2-character codes, as the UI shows them).
export async function gitStatus(dir) {
  const out = await runGit(dir, ['status', '--porcelain=v1', '-b', '-z']);
  const parts = out.split('\0').filter((p) => p !== '');
  let branch = null, ahead = 0;
  const files = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (p.startsWith('## ')) {
      const m = /^## (?:No commits yet on |Initial commit on )?(\S+?)(?:\.\.\.\S+)?(?: \[ahead (\d+)[^\]]*\])?(?: .*)?$/.exec(p);
      if (m) { branch = m[1] === 'HEAD' ? null : m[1]; ahead = m[2] ? Number(m[2]) : 0; }
      continue;
    }
    const code = p.slice(0, 2), file = p.slice(3);
    files.push({ path: file, status: code });
    if (/[RC]/.test(code)) i += 1; // a rename or copy is followed by its old path
  }
  return { current: branch, ahead, files };
}

// Commits everything. The identity comes from the signed-in user, passed on the command line (no repository config is written).
export async function gitCommit(dir, message, identity) {
  await runGit(dir, ['add', '-A']);
  const summary = (await runGit(dir, ['commit', '-m', message], { identity })).trim();
  const commit = (await runGit(dir, ['rev-parse', 'HEAD'])).trim();
  return { commit, summary: summary.split('\n')[0] };
}

export async function gitPush(dir, remote, branch, token) {
  return runGit(dir, ['push', remote, `HEAD:refs/heads/${branch}`], { token });
}

// Clones into `dir` (which must not exist yet). The clone is checked for unsafe settings afterwards; the caller removes it when this throws.
export async function gitClone(remote, dir, token) {
  await runGit(null, ['clone', '--depth', '50', '--no-recurse-submodules', remote, dir], { token, cwd: path.dirname(dir) });
  assertSafeRepo(dir);
}

export async function gitInit(dir) {
  await runGit(null, ['init', '-q', dir], { cwd: path.dirname(dir), confined: false });
}
