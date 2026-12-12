/**
 * The five read-only tools. Each returns plain text; expected failures throw ToolError with the user-facing text.
 */

import { isSecretPath, type Config } from '../repo/config.js';
import { checkPath, checkRef, GitError, runGit, spawnGit, ToolError } from '../repo/git.js';
import type { RepoRegistry, RepoSource, SyncFailure } from '../repo/repos.js';

export type ToolContext = { cfg: Config; registry: RepoRegistry };

/** Directory names whose contents list_files leaves out (vendored or generated code). */
export const EXCLUDED_DIRS = new Set([
  '.git', 'node_modules', 'vendor', 'bower_components', 'dist', 'build', 'target', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', '.tox', '.gradle', 'Pods', 'coverage', '.cache',
]);

type Commit = { sha: string; header: string; at: string };

async function resolveCommit(src: RepoSource, rawRef: string | undefined): Promise<Commit> {
  const ref = checkRef(rawRef);
  const out = await runGit([...src.git, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).catch(async () => {
    const sha = await src.resolveRef?.(ref); // module mode: a ref the mirror lacks is synced on demand
    if (!sha) throw new ToolError(`Error: ref "${ref}" not found in ${src.name}.`);
    return Buffer.from(sha);
  });
  const sha = out.toString('utf8').trim();
  let label = ref;
  if (ref === 'HEAD') {
    const head = await runGit([...src.git, 'symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => undefined);
    label = head?.toString('utf8').trim() || ref;
  }
  const github = await src.mirrorOf?.(sha); // module mode: name GitHub's commit, not the local snapshot
  const at = `${label} (${github ? `GitHub ${github}` : sha.slice(0, 7)})`;
  const warning = ref === 'HEAD' ? staleNote(src.stale, github) : '';
  return { sha, at, header: `${warning ? `${warning}\n` : ''}${src.name}@${at}` };
}

/** A warning when the last default-branch sync failed and GitHub may be ahead of `mirrored`; '' otherwise. */
function staleNote(s: SyncFailure | undefined, mirrored: string | undefined): string {
  if (!s || (s.upstream && s.upstream === mirrored)) return '';
  const ahead = s.upstream ? `GitHub is at ${s.upstream}` : 'GitHub may be ahead';
  return `WARNING: stale mirror, ${ahead}; the last sync (${s.at}) failed: ${s.error}`;
}

const tooLarge = (path: string, c: Commit) =>
  new ToolError(`Error: "${path}" at ${c.at} is too large to mirror through the auth module, so it cannot be read here.`);

function refuseSecret(cfg: Config, path: string): void {
  if (path && isSecretPath(cfg.secretPatterns, path)) {
    throw new ToolError(`Error: "${path}" matches a secret-file pattern and is blocked.`);
  }
}

/** 'blob' | 'tree' | 'commit', 'missing' (in the tree, object not mirrored), or undefined when the path does not exist. */
async function objectType(src: RepoSource, c: Commit, path: string): Promise<string | undefined> {
  if (!path) return 'tree';
  const out = await runGit([...src.git, 'cat-file', '-t', `${c.sha}:${path}`]).catch(() => undefined);
  if (out) return out.toString('utf8').trim();
  const listed = await runGit([...src.git, 'rev-parse', '--verify', '--quiet', `${c.sha}:${path}`]).then(() => true, () => false);
  return listed ? 'missing' : undefined;
}

const notFound = (path: string, c: Commit) => new ToolError(`Error: "${path}" not found at ${c.at}.`);

const clamp = (value: number | undefined, fallback: number, limit: number) => Math.min(value ?? fallback, limit);

export async function listRepos(ctx: ToolContext): Promise<string> {
  if (!ctx.cfg.allowed.length) return 'No repositories are allowed (ALLOWED_REPOS is empty).';
  const { repos, patterns } = await ctx.registry.list();
  const lines = ['Allowed repositories:'];
  for (const r of repos) {
    const stale = staleNote(r.stale, r.github);
    const state = r.error ? `unavailable (${r.error})` : `default_branch=${r.defaultBranch}${r.github ? `  github=${r.github}` : ''}`;
    lines.push(`${r.name}  ${state}  source=${r.mode}${stale ? `  ${stale}` : ''}`);
  }
  if (!repos.length) lines.push('(none yet)');
  if (patterns.length) {
    lines.push('Patterns (any repository of the owner; pass the full owner/name):', ...patterns);
  }
  return lines.join('\n');
}

export async function listFiles(
  ctx: ToolContext,
  args: { repo: string; path?: string; ref?: string; max_depth?: number }
): Promise<string> {
  const path = checkPath(args.path);
  refuseSecret(ctx.cfg, path);
  const src = await ctx.registry.resolve(args.repo);
  const c = await resolveCommit(src, args.ref);
  const type = await objectType(src, c, path);
  if (!type) throw notFound(path, c);
  if (type !== 'tree') throw new ToolError(`Error: "${path}" is a file; use read_file.`);
  const out = await runGit([...src.git, 'ls-tree', '-r', '-t', '-l', '-z', path ? `${c.sha}:${path}` : c.sha]);
  const entries: { depth: number; text: string }[] = [];
  for (const rec of out.toString('utf8').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [, kind, , size] = rec.slice(0, tab).split(/\s+/);
    const rel = rec.slice(tab + 1);
    const segs = rel.split('/');
    if (segs.some((s) => EXCLUDED_DIRS.has(s)) || isSecretPath(ctx.cfg.secretPatterns, rel)) continue;
    if (args.max_depth && segs.length > args.max_depth) continue;
    const full = path ? `${path}/${rel}` : rel;
    const text =
      kind === 'tree' ? `${full}/` : kind === 'commit' ? `${full}  (submodule)`
      : /^\d+$/.test(size ?? '') ? `${full}  (${size} bytes)` : `${full}  (too large to mirror)`;
    entries.push({ depth: segs.length, text });
  }
  const cap = ctx.cfg.caps.listMaxEntries;
  let shown = entries;
  if (entries.length > cap) {
    // Keep the shallowest entries so the top-level shape survives, then restore git's path order.
    const keep = new Set(entries.map((e, i) => ({ e, i })).sort((a, b) => a.e.depth - b.e.depth || a.i - b.i).slice(0, cap).map((x) => x.i));
    shown = entries.filter((_, i) => keep.has(i));
  }
  const lines = [`${c.header} path=${path || '/'} entries=${shown.length}`, ...shown.map((e) => e.text)];
  if (shown.length < entries.length) {
    lines.push(`[truncated: showing ${shown.length} of ${entries.length} entries, shallowest first; pass path or max_depth to narrow]`);
  }
  return lines.join('\n');
}

async function renderFile(
  ctx: ToolContext,
  src: RepoSource,
  c: Commit,
  rawPath: string,
  cap: number,
  range: { start_line?: number; end_line?: number } = {}
): Promise<string> {
  const path = checkPath(rawPath);
  refuseSecret(ctx.cfg, path);
  const type = await objectType(src, c, path);
  if (!type) throw notFound(path, c);
  if (type === 'tree') throw new ToolError(`Error: "${path || '/'}" is a directory; use list_files.`);
  if (type === 'missing') throw tooLarge(path, c);
  if (type !== 'blob') throw notFound(path, c);
  const data = await runGit([...src.git, 'cat-file', 'blob', `${c.sha}:${path}`]);
  if (data.subarray(0, 8000).includes(0)) {
    return `${c.header} ${path}\n[binary file, ${data.length} bytes; content not shown]`;
  }
  const text = data.toString('utf8');
  const lines = text === '' ? [] : text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  const total = lines.length;
  if (!total) return `${c.header} ${path} lines 0 of 0\n(empty file)`;
  const start = range.start_line ?? 1;
  if (start > total) throw new ToolError(`Error: start_line ${start} is past the end of the file (${total} lines).`);
  if (range.end_line !== undefined && range.end_line < start) throw new ToolError('Error: end_line must be >= start_line.');
  const end = Math.min(range.end_line ?? total, total);
  const body: string[] = [];
  let used = 0;
  let last = start - 1;
  let cut = false;
  for (let n = start; n <= end; n++) {
    const line = `${n}\t${lines[n - 1]!.replace(/\r$/, '')}`;
    if (used + line.length + 1 > cap) {
      if (!body.length) {
        body.push(line.slice(0, cap));
        last = n;
        cut = true;
      }
      break;
    }
    body.push(line);
    used += line.length + 1;
    last = n;
  }
  const out = [`${c.header} ${path} lines ${start}-${last} of ${total}`, ...body];
  if (last < end || cut) {
    out.push(
      `[truncated at ${cap} chars: showed lines ${start}-${last} of ${total} total lines${cut ? ` (line ${last} cut)` : ''}; next start_line=${last + 1}]`
    );
  }
  return out.join('\n');
}

export async function readFile(
  ctx: ToolContext,
  args: { repo: string; path: string; ref?: string; start_line?: number; end_line?: number }
): Promise<string> {
  refuseSecret(ctx.cfg, checkPath(args.path));
  const src = await ctx.registry.resolve(args.repo);
  const c = await resolveCommit(src, args.ref);
  return renderFile(ctx, src, c, args.path, ctx.cfg.caps.readMaxChars, args);
}

/** One text block per path; per-file problems stay in that file's block. */
export async function readFiles(
  ctx: ToolContext,
  args: { repo: string; paths: string[]; ref?: string; max_total_chars?: number }
): Promise<{ blocks: string[]; isError: boolean }> {
  const src = await ctx.registry.resolve(args.repo);
  const c = await resolveCommit(src, args.ref);
  const caps = ctx.cfg.caps;
  const total = clamp(args.max_total_chars, caps.readFilesMaxChars, caps.readFilesMaxCharsLimit);
  let remaining = total;
  let failures = 0;
  const blocks: string[] = [];
  const skipped: string[] = [];
  for (const path of args.paths) {
    if (remaining <= 0) {
      skipped.push(path);
      continue;
    }
    let block: string;
    try {
      block = await renderFile(ctx, src, c, path, Math.min(caps.readMaxChars, remaining));
    } catch (err) {
      if (!(err instanceof ToolError || err instanceof GitError)) throw err;
      failures++;
      block = `${path}: ${err instanceof GitError ? `Error: ${err.message}` : err.message}`;
    }
    remaining -= block.length;
    blocks.push(block);
  }
  if (skipped.length) {
    blocks.push(`Skipped, total cap of ${total} chars reached; read them with read_file: ${skipped.join(', ')}`);
  }
  return { blocks, isError: failures === args.paths.length };
}

export async function grep(
  ctx: ToolContext,
  args: { repo: string; query: string; path?: string; glob?: string; ref?: string; max_results?: number; regex?: boolean }
): Promise<string> {
  const path = checkPath(args.path);
  refuseSecret(ctx.cfg, path);
  let glob = '';
  if (args.glob !== undefined && args.glob.trim() !== '') {
    if (args.glob.trim().startsWith(':')) {
      throw new ToolError(`Error: invalid glob "${args.glob}": pathspec magic (leading ":") is not allowed.`);
    }
    glob = checkPath(args.glob, 'glob');
  }
  const src = await ctx.registry.resolve(args.repo);
  const c = await resolveCommit(src, args.ref);
  const type = await objectType(src, c, path);
  if (type === 'missing') throw tooLarge(path, c);
  if (!type || (type !== 'tree' && type !== 'blob')) throw notFound(path, c);
  // A directory is searched as the tree <sha>:<dir>; a single file as its parent tree limited to its name.
  const slash = path.lastIndexOf('/');
  const dir = type === 'tree' ? path : path.slice(0, Math.max(slash, 0));
  const pathspec = type === 'tree' ? (glob ? [glob] : []) : [`:(literal)${path.slice(slash + 1)}`];
  const treeish = dir ? `${c.sha}:${dir}` : c.sha;

  const caps = ctx.cfg.caps;
  const max = clamp(args.max_results, caps.grepMaxResults, caps.grepMaxResultsLimit);
  const hits: string[] = [];
  let more = false;
  const child = spawnGit([
    ...src.git, 'grep', '-n', '-I', '-z', '--no-color', args.regex ? '-E' : '-F', '-e', args.query, treeish, '--', ...pathspec,
  ]);
  let buf = '';
  let stderr = '';
  let stopped = false;
  const take = (rec: string) => {
    const a = rec.indexOf('\0');
    const b = rec.indexOf('\0', a + 1);
    if (a < 0 || b < 0) return;
    let rel = rec.slice(treeish.length, a);
    if (rel.startsWith(':') || rel.startsWith('/')) rel = rel.slice(1);
    const file = dir ? `${dir}/${rel}` : rel;
    if (isSecretPath(ctx.cfg.secretPatterns, file)) return;
    if (hits.length >= max) {
      more = true;
      stopped = true;
      child.kill();
      return;
    }
    let line = rec.slice(b + 1).trim();
    if (line.length > caps.grepLineMaxChars) line = `${line.slice(0, caps.grepLineMaxChars)}...`;
    hits.push(`${file}:${rec.slice(a + 1, b)}: ${line}`);
  };
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (stopped) return;
    buf += chunk;
    let nl: number;
    while (!stopped && (nl = buf.indexOf('\n')) >= 0) {
      take(buf.slice(0, nl));
      buf = buf.slice(nl + 1);
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    stderr += chunk;
  });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  if (!stopped && buf) take(buf);
  if (!stopped && code !== 0 && code !== 1) throw new GitError(stderr || `exit ${code}`, code);
  // git grep reports blobs the mirror lacks (too large to mirror) on stderr and searches the rest.
  const unread = [...stderr.matchAll(/^error: '([^']*)': unable to read/gm)]
    .map((m) => m[1]!.slice(treeish.length).replace(/^[:/]/, ''))
    .map((rel) => (dir ? `${dir}/${rel}` : rel))
    .filter((file) => !isSecretPath(ctx.cfg.secretPatterns, file));

  const where = [path && `path=${path}`, glob && `glob=${glob}`].filter(Boolean).join(' ');
  const lines = [
    `${c.header} grep "${args.query}" (${args.regex ? 'regex' : 'fixed'})${where ? ` ${where}` : ''} hits=${hits.length}`,
    ...(hits.length ? hits : ['No matches.']),
  ];
  if (more) {
    lines.push(`[stopped at max_results=${max}; narrow with path or glob, or raise max_results (hard max ${caps.grepMaxResultsLimit})]`);
  }
  if (unread.length) lines.push(`[not searched, too large to mirror: ${[...new Set(unread)].join(', ')}]`);
  return lines.join('\n');
}
