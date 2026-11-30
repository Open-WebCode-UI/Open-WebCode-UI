import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.js';

// Confines every process the agent or a user can start from a project (shells, notebook kernels) to that project's folder.
//
// Without this, a shell runs as the server's OS user and can read the server's data directory (encryption key, database, other users'
// workspaces) and the server's own .env. Confinement:
//   - macOS: sandbox-exec with a profile that denies reads of the data directory, the server's repository and the user's credential folders,
//     and denies writes everywhere except the project folder and temporary directories. Later rules win, so the project folder is re-allowed.
//   - Linux: bubblewrap, which mounts only the project folder (plus read-only system paths). Everything else is not there to read.
//   - Anywhere else: no sandbox. Shells refuse to start unless the deployer sets SHELL_UNSANDBOXED=1, a deliberate acknowledgement.
// Network access is NOT restricted (package installs and tests need it). That is a known gap; see the blindspot notes.

const APP_ROOT = fileURLToPath(new URL('../../..', import.meta.url)); // the repository root: holds .env and the server's code

function onPath(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    const f = path.join(dir, name);
    try { fs.accessSync(f, fs.constants.X_OK); return f; } catch { /* keep looking */ }
  }
  return null;
}

// 'sandbox-exec' | 'bwrap' | 'none'
export function sandboxKind() {
  if (process.platform === 'darwin') return fs.existsSync('/usr/bin/sandbox-exec') ? 'sandbox-exec' : 'none';
  if (process.platform === 'linux') return onPath('bwrap') ? 'bwrap' : 'none';
  return 'none';
}

export class NoSandbox extends Error {
  constructor() { super('The shell sandbox is not available on this server, so shell commands are refused. An administrator must install bubblewrap (Linux) or use macOS sandbox-exec, or set SHELL_UNSANDBOXED=1 to accept unconfined shells.'); this.name = 'NoSandbox'; this.code = 'no_sandbox'; }
}

const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const sbplString = (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;

// Exported for tests: the macOS profile for one project folder.
export function macProfile(cwd) {
  const home = real(os.homedir());
  const denyRead = [config.dataDir, APP_ROOT, `${home}/.ssh`, `${home}/.aws`, `${home}/.gnupg`, `${home}/.netrc`, `${home}/.config/gcloud`, `${home}/.docker`, `${home}/.kube`]
    .map((p) => `(subpath ${sbplString(real(p))})`).join(' ');
  const project = `(subpath ${sbplString(cwd)})`;
  return [
    '(version 1)',
    '(allow default)',
    `(deny file-read* ${denyRead})`,
    '(allow file-read-metadata)', // the shell must stat the folders above the project (getcwd); names and sizes are not secrets
    `(allow file-read* file-write* ${project})`,
    `(deny file-write* (require-not (require-any ${project} (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/dev"))))`,
    // Git's settings and hooks name programs Git runs. Nothing inside the sandbox may change them (the rule comes last, so it wins).
    `(deny file-write* (literal ${sbplString(`${cwd}/.git/config`)}) (subpath ${sbplString(`${cwd}/.git/hooks`)}))`,
  ].join('\n');
}

function bwrapArgs(cwd) {
  const ro = ['/usr', '/bin', '/sbin', '/lib', '/lib64', '/etc', '/opt', '/nix'].flatMap((p) => ['--ro-bind-try', p, p]);
  // The project's Git config and hooks are re-mounted read-only over the writable project folder.
  const gitRo = [`${cwd}/.git/config`, `${cwd}/.git/hooks`].flatMap((p) => ['--ro-bind-try', p, p]);
  return ['--die-with-parent', '--unshare-pid', '--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp', ...ro, '--bind', cwd, cwd, ...gitRo, '--chdir', cwd];
}

// Wraps a command so it runs confined to `cwd`. Throws NoSandbox when there is no sandbox and no explicit override.
export function confine(file, args, cwd) {
  const dir = real(cwd);
  const kind = sandboxKind();
  if (kind === 'sandbox-exec') return { file: '/usr/bin/sandbox-exec', args: ['-p', macProfile(dir), file, ...args] };
  if (kind === 'bwrap') return { file: onPath('bwrap'), args: [...bwrapArgs(dir), '--', file, ...args] };
  if (process.env.SHELL_UNSANDBOXED === '1') return { file, args };
  throw new NoSandbox();
}
