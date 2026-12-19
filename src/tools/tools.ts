/**
 * The read-only tools. Each returns plain text except read_image (one image plus its text line); expected failures throw
 * ToolError with the user-facing text.
 */

import { globToRegExp, isSecretPath, type Config } from '../repo/config.js';
import { checkPath, checkRef, GitError, runGit, spawnGit, ToolError } from '../repo/git.js';
import type { RepoRegistry, RepoSource, SyncFailure } from '../repo/repos.js';
import { MEMORY_READ_MAX_BYTES } from '../utils/limits.js';
import { rasterInfo, rasterizeSvg } from './image.js';

export type ToolContext = { cfg: Config; registry: RepoRegistry };

/** Directory names whose contents list_files leaves out (vendored or generated code). */
export const EXCLUDED_DIRS = new Set([
  '.git', 'node_modules', 'vendor', 'bower_components', 'dist', 'build', 'target', '.next', '.nuxt',
  '__pycache__', '.venv', 'venv', '.tox', '.gradle', 'Pods', 'coverage', '.cache',
]);

type Commit = { sha: string; github?: string; label: string; header: string; at: string };

async function resolveCommit(src: RepoSource, rawRef: string | undefined, forceRemote = false): Promise<Commit> {
  const ref = checkRef(rawRef);
  let sha: string;
  if (forceRemote && src.resolveRef && ref !== 'HEAD') {
    const remoteSha = await src.resolveRef(ref);
    if (!remoteSha) throw new ToolError(`Error: ref "${ref}" not found in ${src.name}.`);
    sha = remoteSha;
  } else {
    const out = await runGit([...src.git, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).catch(async () => {
      const remoteSha = await src.resolveRef?.(ref); // module mode: a ref the mirror lacks is synced on demand
      if (!remoteSha) throw new ToolError(`Error: ref "${ref}" not found in ${src.name}.`);
      return Buffer.from(remoteSha);
    });
    sha = out.toString('utf8').trim();
  }
  let label = ref;
  if (ref === 'HEAD') {
    const head = await runGit([...src.git, 'symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => undefined);
    label = head?.toString('utf8').trim() || ref;
  }
  const github = await src.mirrorOf?.(sha); // module mode: name GitHub's commit, not the local snapshot
  const at = `${label} (${github ? `GitHub ${github}` : sha.slice(0, 7)})`;
  const warning = ref === 'HEAD' ? staleNote(src.stale, github) : '';
  return { sha, github, label, at, header: `${warning ? `${warning}\n` : ''}${src.name}@${at}` };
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
  args: { repo: string; path?: string; ref?: string; max_depth?: number; glob?: string }
): Promise<string> {
  const path = checkPath(args.path);
  refuseSecret(ctx.cfg, path);
  let glob = '';
  let globRe: RegExp | undefined;
  if (args.glob !== undefined && args.glob.trim() !== '') {
    if (args.glob.trim().startsWith(':')) {
      throw new ToolError(`Error: invalid glob "${args.glob}": pathspec magic (leading ":") is not allowed.`);
    }
    glob = checkPath(args.glob, 'glob');
    globRe = globToRegExp(glob);
  }
  const src = await ctx.registry.resolve(args.repo);
  const c = await resolveCommit(src, args.ref);
  const type = await objectType(src, c, path);
  if (!type) throw notFound(path, c);
  if (type !== 'tree') throw new ToolError(`Error: "${path}" is a file; use read_file.`);
  const out = await runGit([...src.git, 'ls-tree', '-r', '-t', '-l', '-z', path ? `${c.sha}:${path}` : c.sha]);
  const entries: { depth: number; text: string }[] = [];
  const globHasSlash = glob.includes('/');
  for (const rec of out.toString('utf8').split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0) continue;
    const [, kind, , size] = rec.slice(0, tab).split(/\s+/);
    const rel = rec.slice(tab + 1);
    const segs = rel.split('/');
    if (segs.some((s) => EXCLUDED_DIRS.has(s)) || isSecretPath(ctx.cfg.secretPatterns, rel)) continue;
    if (args.max_depth && segs.length > args.max_depth) continue;
    const full = path ? `${path}/${rel}` : rel;
    if (globRe) {
      if (kind === 'tree') continue;
      const base = segs[segs.length - 1] ?? rel;
      if (globHasSlash ? !(globRe.test(rel) || globRe.test(full)) : !globRe.test(base)) continue;
    }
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
  const lines = [`${c.header} path=${path || '/'}${glob ? ` glob=${glob}` : ''} entries=${shown.length}`, ...shown.map((e) => e.text)];
  if (shown.length < entries.length) {
    lines.push(`[truncated: showing ${shown.length} of ${entries.length} entries, shallowest first; pass path, glob, or max_depth to narrow]`);
  }
  return lines.join('\n');
}

/** The bytes of a file at a commit (secret check is the caller's); module mode fetches a blob the mirror lacks. */
async function readBlob(src: RepoSource, c: Commit, path: string): Promise<Buffer> {
  let type = await objectType(src, c, path);
  if (!type) throw notFound(path, c);
  if (type === 'tree') throw new ToolError(`Error: "${path || '/'}" is a directory; use list_files.`);
  if (type === 'missing' && src.fetchMissingBlob) {
    const blobSha = (await runGit([...src.git, 'rev-parse', '--verify', '--quiet', `${c.sha}:${path}`]).catch(() => undefined))?.toString('utf8').trim();
    if (blobSha && (await src.fetchMissingBlob(blobSha))) {
      type = 'blob';
    }
  }
  if (type === 'missing') throw tooLarge(path, c);
  if (type !== 'blob') throw notFound(path, c);
  const size = Number((await runGit([...src.git, 'cat-file', '-s', `${c.sha}:${path}`])).toString('utf8').trim());
  if (size > MEMORY_READ_MAX_BYTES) {
    throw new ToolError(`Error: "${path}" at ${c.at} is ${size} bytes, over the ${MEMORY_READ_MAX_BYTES}-byte in-memory ceiling, so it cannot be read here.`);
  }
  return runGit([...src.git, 'cat-file', 'blob', `${c.sha}:${path}`]);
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
  const data = await readBlob(src, c, path);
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

export type ReadFileSpec = string | { path: string; start_line?: number; end_line?: number };

/** One text block per path; per-file problems stay in that file's block. */
export async function readFiles(
  ctx: ToolContext,
  args: { repo: string; paths: ReadFileSpec[]; ref?: string; max_total_chars?: number }
): Promise<{ blocks: string[]; isError: boolean }> {
  const src = await ctx.registry.resolve(args.repo);
  const c = await resolveCommit(src, args.ref);
  const caps = ctx.cfg.caps;
  const total = clamp(args.max_total_chars, caps.readFilesMaxChars, caps.readFilesMaxCharsLimit);
  let remaining = total;
  let failures = 0;
  const blocks: string[] = [];
  const skipped: string[] = [];
  for (const raw of args.paths) {
    const spec = typeof raw === 'string' ? { path: raw } : raw;
    if (remaining <= 0) {
      skipped.push(spec.path);
      continue;
    }
    let block: string;
    try {
      block = await renderFile(ctx, src, c, spec.path, Math.min(caps.readMaxChars, remaining), spec);
    } catch (err) {
      if (!(err instanceof ToolError || err instanceof GitError)) throw err;
      failures++;
      block = `${spec.path}: ${err instanceof GitError ? `Error: ${err.message}` : err.message}`;
    }
    remaining -= block.length;
    blocks.push(block);
  }
  if (skipped.length) {
    blocks.push(`Skipped, total cap of ${total} chars reached; read them with read_file: ${skipped.join(', ')}`);
  }
  return { blocks, isError: failures === args.paths.length };
}

const GREP_CONTEXT_MAX = 20;
const GREP_CONTEXT_CHAR_CAP = 40_000;

export async function grep(
  ctx: ToolContext,
  args: { repo: string; query: string; path?: string; glob?: string; ref?: string; max_results?: number; regex?: boolean; context?: number }
): Promise<string> {
  const path = checkPath(args.path);
  refuseSecret(ctx.cfg, path);
  const ctxLines = args.context ?? 0;
  if (!Number.isInteger(ctxLines) || ctxLines < 0 || ctxLines > GREP_CONTEXT_MAX) {
    throw new ToolError(`Error: context must be an integer between 0 and ${GREP_CONTEXT_MAX}.`);
  }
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
  const hitRefs: Array<{ file: string; lineNum: number }> = [];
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
    const lineNumStr = rec.slice(a + 1, b);
    if (ctxLines > 0) {
      const lineNum = Number.parseInt(lineNumStr, 10);
      if (Number.isInteger(lineNum) && lineNum >= 1) {
        hitRefs.push({ file, lineNum });
        hits.push('');
      }
      return;
    }
    let line = rec.slice(b + 1).trim();
    if (line.length > caps.grepLineMaxChars) line = `${line.slice(0, caps.grepLineMaxChars)}...`;
    hits.push(`${file}:${lineNumStr}: ${line}`);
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
  const header = `${c.header} grep "${args.query}" (${args.regex ? 'regex' : 'fixed'})${where ? ` ${where}` : ''} hits=${hits.length}`;

  if (ctxLines === 0 || hits.length === 0) {
    const lines = [header, ...(hits.length ? hits : ['No matches.'])];
    if (more) {
      lines.push(`[stopped at max_results=${max}; narrow with path or glob, or raise max_results (hard max ${caps.grepMaxResultsLimit})]`);
    }
    if (unread.length) lines.push(`[not searched, too large to mirror: ${[...new Set(unread)].join(', ')}]`);
    return lines.join('\n');
  }

  // Context mode (A5): read one blob per matched file, merge overlapping/adjacent windows, preserve indentation.
  const byFile = new Map<string, number[]>();
  for (const h of hitRefs) {
    const arr = byFile.get(h.file);
    if (arr) arr.push(h.lineNum);
    else byFile.set(h.file, [h.lineNum]);
  }
  const out: string[] = [header];
  let used = header.length;
  let contextTruncated = false;

  const pushLine = (line: string): boolean => {
    if (used + line.length + 1 > GREP_CONTEXT_CHAR_CAP) {
      contextTruncated = true;
      return false;
    }
    out.push(line);
    used += line.length + 1;
    return true;
  };

  for (const [file, matchLines] of byFile) {
    if (contextTruncated) break;
    const data = await runGit([...src.git, 'cat-file', 'blob', `${c.sha}:${file}`]).catch(() => undefined);
    if (!data) continue;
    const rawText = data.toString('utf8');
    const fileLines = rawText === '' ? [] : rawText.split('\n');
    if (rawText.endsWith('\n')) fileLines.pop();
    const total = fileLines.length;
    if (!total) continue;

    const matchSet = new Set(matchLines);
    const windows = matchLines
      .map((ln) => ({ start: Math.max(1, ln - ctxLines), end: Math.min(total, ln + ctxLines) }))
      .sort((a, b) => a.start - b.start);
    const merged: Array<{ start: number; end: number }> = [];
    for (const w of windows) {
      const prev = merged[merged.length - 1];
      if (prev && w.start <= prev.end + 1) {
        prev.end = Math.max(prev.end, w.end);
      } else {
        merged.push({ ...w });
      }
    }

    if (!pushLine(`=== ${file} ===`)) break;
    for (let wi = 0; wi < merged.length && !contextTruncated; wi++) {
      if (wi > 0 && !pushLine('--')) break;
      const w = merged[wi]!;
      for (let n = w.start; n <= w.end; n++) {
        const sep = matchSet.has(n) ? ':' : '-';
        const raw = fileLines[n - 1]!.replace(/\r$/, '');
        if (!pushLine(`${n}${sep} ${raw}`)) break;
      }
    }
  }

  if (contextTruncated) {
    out.push(`[truncated at ${GREP_CONTEXT_CHAR_CAP} chars; narrow with path, glob, or smaller context]`);
  }
  if (more) {
    out.push(`[stopped at max_results=${max}; narrow with path or glob, or raise max_results (hard max ${caps.grepMaxResultsLimit})]`);
  }
  if (unread.length) out.push(`[not searched, too large to mirror: ${[...new Set(unread)].join(', ')}]`);
  return out.join('\n');
}

/** W1-5: Resolve a branch, tag, or commit ref to its exact 40-char commit SHA and committer timestamp. */
export async function resolveRef(
  ctx: ToolContext,
  args: { repo: string; ref?: string; fresh?: boolean }
): Promise<string> {
  const fresh = args.fresh ?? true;
  const ref = checkRef(args.ref);
  let src = await ctx.registry.resolve(args.repo);
  if (fresh && src.refresh && (ref === 'HEAD' || src.mode === 'github')) {
    await src.refresh();
    src = await ctx.registry.resolve(args.repo);
  }
  const c = await resolveCommit(src, ref, fresh && src.mode === 'module');
  const exactSha = c.github ?? c.sha;
  let committedAt: string | undefined;
  if (src.mode === 'module' && c.github && src.commitDate) {
    committedAt = await src.commitDate(c.github);
  } else {
    committedAt = (await runGit([...src.git, 'log', '-1', '--format=%cI', c.sha]).catch(() => undefined))?.toString('utf8').trim();
  }
  const lines = [
    `repo: ${src.name}`,
    `ref: ${c.label}`,
    `sha: ${exactSha}`,
    `committed_at: ${committedAt || 'unknown'}`,
    `source: ${src.mode} (fresh=${fresh})`,
  ];
  const warning = ref === 'HEAD' ? staleNote(src.stale, c.github) : '';
  if (warning) lines.push(warning);
  return lines.join('\n');
}

const COMPARE_DEFAULT_MAX_CHARS = 40_000;
const COMPARE_HARD_MAX_CHARS = 100_000;

/** W1-5: Compare two refs/commits returning changed file stats and a capped unified diff (secrets excluded). */
export async function compareCommits(
  ctx: ToolContext,
  args: { repo: string; base: string; head: string; path?: string; max_chars?: number }
): Promise<string> {
  const path = checkPath(args.path);
  refuseSecret(ctx.cfg, path);
  const src = await ctx.registry.resolve(args.repo);
  const baseCommit = await resolveCommit(src, args.base);
  const headCommit = await resolveCommit(src, args.head);
  const pathspec = path ? ['--', path] : [];

  // SEC-250 / SEC-251: read NUL-separated unquoted paths (-z), pass kept names with :(literal) and
  // explicitly exclude every dropped secret-pattern path with :(exclude,literal) so neither crafted
  // filenames (*, ?, leading :) nor file-to-directory transitions (config -> config/.env) can leak secrets.
  const numstatRaw = (
    await runGit([...src.git, '--literal-pathspecs', 'diff', '--numstat', '-z', '--no-renames', baseCommit.sha, headCommit.sha, ...pathspec])
  ).toString('utf8');
  const files: Array<{ file: string; added: string; deleted: string }> = [];
  const excluded: string[] = [];
  let totalAdded = 0;
  let totalDeleted = 0;
  for (const entry of numstatRaw.split('\0')) {
    if (!entry) continue;
    const tab1 = entry.indexOf('\t');
    const tab2 = tab1 === -1 ? -1 : entry.indexOf('\t', tab1 + 1);
    if (tab1 === -1 || tab2 === -1) continue;
    const added = entry.slice(0, tab1);
    const deleted = entry.slice(tab1 + 1, tab2);
    const file = entry.slice(tab2 + 1);
    if (!file) continue;
    if (isSecretPath(ctx.cfg.secretPatterns, file)) {
      excluded.push(file);
      continue;
    }
    files.push({ file, added, deleted });
    if (/^\d+$/.test(added)) totalAdded += Number(added);
    if (/^\d+$/.test(deleted)) totalDeleted += Number(deleted);
  }

  const lines = [
    `${src.name} compare ${baseCommit.at} .. ${headCommit.at}${path ? ` path=${path}` : ''}`,
    `files=${files.length} (+${totalAdded}/-${totalDeleted})`,
  ];
  if (!files.length) {
    lines.push('No differences.');
    return lines.join('\n');
  }
  lines.push(...files.map((f) => (f.added === '-' ? `binary ${f.file}` : `+${f.added}/-${f.deleted} ${f.file}`)));

  const cap = clamp(args.max_chars, COMPARE_DEFAULT_MAX_CHARS, COMPARE_HARD_MAX_CHARS);
  const diffRaw = (
    await runGit([
      ...src.git,
      'diff',
      '--no-color',
      '--no-renames',
      '-U3',
      baseCommit.sha,
      headCommit.sha,
      '--',
      ...files.map((f) => `:(literal)${f.file}`),
      ...excluded.map((f) => `:(exclude,literal)${f}`),
    ])
  ).toString('utf8');
  if (diffRaw.length > cap) {
    lines.push('', diffRaw.slice(0, cap), `[truncated diff at ${cap} chars of ${diffRaw.length} total; pass path or higher max_chars up to ${COMPARE_HARD_MAX_CHARS}]`);
  } else if (diffRaw.trim()) {
    lines.push('', diffRaw.trimEnd());
  }
  return lines.join('\n');
}

const SHA40 = /^[0-9a-f]{40}$/;
const API_PAGE = 100;
const API_MAX_PAGES = 10;

/** GET a GitHub REST path under the repository; 200 JSON or a ToolError naming the status. */
async function apiJson(src: RepoSource, path: string): Promise<unknown> {
  if (!src.api) {
    throw new ToolError(`Error: ${src.name} is a local source with no GitHub API; pull request and check metadata need a github or module source.`);
  }
  const res = await src.api(path);
  const where = `${src.name} ${path.split('?')[0]}`;
  if (res.status === 404) throw new ToolError(`Error: GitHub answered 404 for ${where} (unknown repository or commit, or not visible to the credential).`);
  if (res.status !== 200) throw new ToolError(`Error: GitHub answered HTTP ${res.status} for ${where}.`);
  try {
    return JSON.parse(res.body.toString('utf8'));
  } catch {
    throw new ToolError(`Error: GitHub returned unreadable JSON for ${where}.`);
  }
}

type GhPull = { number?: number; title?: string; draft?: boolean; user?: { login?: string }; head?: { ref?: string; sha?: string }; base?: { ref?: string }; updated_at?: string };

/** W2-4: open pull requests (intake checks that none are open). */
export async function listOpenPulls(ctx: ToolContext, args: { repo: string }): Promise<string> {
  const src = await ctx.registry.resolve(args.repo);
  const pulls: GhPull[] = [];
  let more = false;
  for (let page = 1; page <= API_MAX_PAGES; page++) {
    const batch = await apiJson(src, `/pulls?state=open&per_page=${API_PAGE}&page=${page}`);
    if (!Array.isArray(batch)) throw new ToolError(`Error: GitHub returned an unexpected pull request list for ${src.name}.`);
    pulls.push(...(batch as GhPull[]));
    if (batch.length < API_PAGE) break;
    more = page === API_MAX_PAGES;
  }
  const lines = [`${src.name} open pull requests: ${pulls.length}${more ? '+' : ''}`];
  for (const p of pulls) {
    lines.push(
      `#${p.number} ${p.draft ? '[draft] ' : ''}${p.title ?? ''}  ${p.head?.ref ?? '?'} -> ${p.base?.ref ?? '?'}  head=${p.head?.sha ?? '?'}  by ${p.user?.login ?? '?'}  updated ${p.updated_at ?? '?'}`
    );
  }
  if (more) lines.push(`[more than ${pulls.length} open pull requests; only the first ${pulls.length} are listed]`);
  return lines.join('\n');
}

type GhRun = { name?: string; status?: string; conclusion?: string | null; app?: { slug?: string }; completed_at?: string | null };
type GhStatus = { context?: string; state?: string; description?: string | null };

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'startup_failure', 'stale']);

/** green: every check run completed without a failing conclusion and every status succeeded; none: nothing reported. */
export function checksVerdict(runs: GhRun[], statuses: GhStatus[]): 'green' | 'failing' | 'pending' | 'none' {
  if (!runs.length && !statuses.length) return 'none';
  if (runs.some((r) => FAILED_CONCLUSIONS.has(r.conclusion ?? '')) || statuses.some((s) => s.state === 'failure' || s.state === 'error')) return 'failing';
  if (runs.some((r) => r.status !== 'completed') || statuses.some((s) => s.state !== 'success')) return 'pending';
  return 'green';
}

/** W2-4: CI state of one exact commit (check runs plus legacy commit statuses). */
export async function getCommitChecks(ctx: ToolContext, args: { repo: string; sha: string }): Promise<string> {
  const sha = args.sha.trim().toLowerCase();
  if (!SHA40.test(sha)) throw new ToolError('Error: sha must be a full 40-character commit SHA (resolve_ref returns one).');
  const src = await ctx.registry.resolve(args.repo);
  const runs: GhRun[] = [];
  let total = 0;
  for (let page = 1; page <= API_MAX_PAGES; page++) {
    const body = (await apiJson(src, `/commits/${sha}/check-runs?per_page=${API_PAGE}&page=${page}`)) as { total_count?: number; check_runs?: GhRun[] };
    if (!Array.isArray(body?.check_runs)) throw new ToolError(`Error: GitHub returned an unexpected check run list for ${src.name}.`);
    total = body.total_count ?? runs.length + body.check_runs.length;
    runs.push(...body.check_runs);
    if (body.check_runs.length < API_PAGE || runs.length >= total) break;
  }
  const combined = (await apiJson(src, `/commits/${sha}/status?per_page=${API_PAGE}`)) as { statuses?: GhStatus[] };
  const statuses = Array.isArray(combined?.statuses) ? combined.statuses : [];
  const lines = [
    `${src.name} checks for ${sha}`,
    `verdict: ${checksVerdict(runs, statuses)} (check_runs=${runs.length}${total > runs.length ? ` of ${total}` : ''}, statuses=${statuses.length})`,
  ];
  if (runs.length) {
    lines.push('check_runs:');
    for (const r of runs) {
      lines.push(`- ${r.name ?? '?'}  ${r.status ?? '?'}/${r.conclusion ?? '-'}  app=${r.app?.slug ?? '?'}  completed_at=${r.completed_at ?? '-'}`);
    }
  }
  if (statuses.length) {
    lines.push('statuses:');
    for (const s of statuses) lines.push(`- ${s.context ?? '?'}  ${s.state ?? '?'}${s.description ? `  ${s.description}` : ''}`);
  }
  if (total > runs.length) lines.push(`[only the first ${runs.length} of ${total} check runs are listed; the verdict covers those]`);
  return lines.join('\n');
}

const IMAGE_MAX_SIDE = 2048;

export type ImageResult = { data: string; mimeType: string; text: string };

/** W2-1: one PNG, JPEG, WebP or SVG file as an image (SVG rendered to PNG) with natural size and bytes. */
export async function readImage(ctx: ToolContext, args: { repo: string; path: string; ref?: string }): Promise<ImageResult> {
  const path = checkPath(args.path);
  if (!path) throw new ToolError('Error: path is required (image file inside the repo).');
  refuseSecret(ctx.cfg, path);
  const src = await ctx.registry.resolve(args.repo);
  const c = await resolveCommit(src, args.ref);
  const data = await readBlob(src, c, path);
  const info = rasterInfo(data);
  if (info) {
    return { data: data.toString('base64'), mimeType: info.mime, text: `${c.header} ${path} ${info.mime} ${info.width}x${info.height} ${data.length} bytes` };
  }
  if (/\.svg$/i.test(path)) {
    let r: Awaited<ReturnType<typeof rasterizeSvg>>;
    try {
      r = await rasterizeSvg(data, IMAGE_MAX_SIDE);
    } catch (err) {
      throw new ToolError(`Error: "${path}" is not a renderable SVG (${err instanceof Error ? err.message : String(err)}).`);
    }
    return {
      data: r.png.toString('base64'),
      mimeType: 'image/png',
      text: `${c.header} ${path} image/svg+xml ${r.width}x${r.height} ${data.length} bytes; rendered as image/png ${r.renderedWidth}x${r.renderedHeight} ${r.png.length} bytes`,
    };
  }
  throw new ToolError(`Error: "${path}" is not a PNG, JPEG, WebP or SVG image.`);
}
