/**
 * The only place that runs git. Argument arrays through execFile/spawn, never a shell.
 */

import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { MEMORY_READ_MAX_BYTES } from '../utils/limits.js';

/** An expected, user-facing failure: its message is the tool's error text. */
export class ToolError extends Error {}

export class GitError extends Error {
  constructor(readonly stderr: string, readonly code: number | string | null) {
    super(`git failed (${stderr.split('\n').find((l) => l.trim()) ?? `exit ${code}`})`);
  }
}

const BASE_ENV: Record<string, string> = {
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  LC_ALL: 'C',
};

/**
 * The single credential seam for github mode. OSS users set GITHUB_TOKEN; another credential route plugs in here.
 * The token travels as an http.extraHeader through GIT_CONFIG_* env: never argv, never the stored remote URL.
 */
export function githubCredentialEnv(token: string | undefined = process.env.GITHUB_TOKEN): Record<string, string> {
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

export type GitOptions = { env?: Record<string, string>; timeoutMs?: number; maxBuffer?: number; input?: string | Buffer };

const gitEnv = (extra?: Record<string, string>) => ({ ...process.env, ...BASE_ENV, ...extra });

export function runGit(args: string[], opts: GitOptions = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      'git',
      args,
      {
        encoding: 'buffer',
        env: gitEnv(opts.env),
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: opts.maxBuffer ?? MEMORY_READ_MAX_BYTES,
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException).code ?? null;
          reject(new GitError(stderr?.toString('utf8') || err.message, code));
        } else {
          resolve(stdout);
        }
      }
    );
    if (opts.input !== undefined) child.stdin?.end(opts.input);
  });
}

/** Streaming git for output that may be cut early (grep). Caller kills it when done. */
export function spawnGit(args: string[], opts: GitOptions = {}): ChildProcessWithoutNullStreams {
  return spawn('git', args, { env: gitEnv(opts.env), timeout: opts.timeoutMs ?? 60_000 });
}

/** Normalises a repository-relative path; refuses `..` segments and absolute paths. "" is the root. */
export function checkPath(raw: string | undefined, label = 'path'): string {
  const path = (raw ?? '').trim();
  if (path.startsWith('/') || /^[A-Za-z]:[\\/]/.test(path)) {
    throw new ToolError(`Error: invalid ${label} "${path}": absolute paths are not allowed.`);
  }
  if (path.includes('\0')) throw new ToolError(`Error: invalid ${label}: NUL byte.`);
  const segments = path.split(/[\\/]/);
  if (segments.includes('..')) {
    throw new ToolError(`Error: invalid ${label} "${path}": ".." segments are not allowed.`);
  }
  return path.split('/').filter((s) => s !== '' && s !== '.').join('/');
}

export function checkRef(raw: string | undefined): string {
  const ref = (raw ?? '').trim() || 'HEAD';
  if (ref.startsWith('-')) throw new ToolError(`Error: invalid ref "${ref}": refs may not start with "-".`);
  // "main:secrets" would name a subtree whose entries lose their path prefix and slip past the secret-path filter.
  if (ref.includes(':')) throw new ToolError(`Error: invalid ref "${ref}": refs may not contain ":".`);
  return ref;
}
