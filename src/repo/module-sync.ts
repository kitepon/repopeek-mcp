/**
 * Module mode: mirrors a GitHub repository into a local bare repo through the BellTeam auth module's http op, so the
 * GitHub PAT never enters RepoPeek. Blob and tree ids are content hashes, so every rebuilt object must carry GitHub's
 * id; only the commit is a local, deterministic snapshot. Refs move only after the root tree id matched.
 */

import { moduleGet, moduleGetStream, type ModuleResponse } from '../utils/auth-module.js';
import { runGit, ToolError } from './git.js';

export type ModuleRepo = {
  /** `owner/name` as shown to the caller. */
  label: string;
  /** Owner as written in REPOPEEK_MODULE_ITEMS: it must equal the item base `https://api.github.com/repos/<owner>`. */
  owner: string;
  /** Repository name, the segment after the owner. */
  repo: string;
  item: string;
  socket: string | undefined;
  git: string[];
};

type Entry = { mode: string; type: string; sha: string; name: string };
type GhEntry = { path?: unknown; mode?: unknown; type?: unknown; sha?: unknown };
type GhTree = { truncated?: boolean; tree?: GhEntry[] };

const SHA = /^[0-9a-f]{40}$/;
const JSON_ACCEPT = 'application/vnd.github+json';
const BLOB_CONCURRENCY = 4;
const AT = '2000-01-01T00:00:00Z';
const SNAPSHOT_ENV = {
  GIT_AUTHOR_NAME: 'RepoPeek', GIT_AUTHOR_EMAIL: 'repopeek@localhost', GIT_AUTHOR_DATE: AT,
  GIT_COMMITTER_NAME: 'RepoPeek', GIT_COMMITTER_EMAIL: 'repopeek@localhost', GIT_COMMITTER_DATE: AT,
};
// A ref becomes part of the module path: no "..", no "." segment, nothing a URL parser could read as a separator.
const REF_SEGMENT = /^[A-Za-z0-9_+@-][A-Za-z0-9._+@-]*$/;
const isSafeRef = (ref: string) => !ref.includes('..') && ref.split('/').every((s) => REF_SEGMENT.test(s));

/** GitHub answered 404 for the repository itself: deleted, renamed or no longer granted to the item. */
export class RepoGone extends ToolError {}

const fail = (r: ModuleRepo, reason: string) =>
  new ToolError(`Error: could not sync ${r.label} through the auth module (${reason}).`);

// Full API path: the module keeps it only if it stays under the item's base path (/repos/<owner>).
const apiPath = (r: ModuleRepo, path: string) => `/repos/${r.owner}/${r.repo}${path}`;

async function get(r: ModuleRepo, path: string, accept = JSON_ACCEPT): Promise<ModuleResponse> {
  if (!r.socket) throw fail(r, 'REPOPEEK_AUTH_SOCKET is not set');
  try {
    return await moduleGet(r.socket, r.item, apiPath(r, path), accept);
  } catch (err) {
    throw fail(r, err instanceof Error ? err.message : String(err));
  }
}

/** GET a GitHub REST path under the repository through the auth module (pull request and check metadata). */
export async function moduleApiGet(r: ModuleRepo, path: string): Promise<ModuleResponse> {
  if (!r.socket) throw new ToolError(`Error: REPOPEEK_AUTH_SOCKET is not set, so ${r.label} has no GitHub API route.`);
  let res: ModuleResponse;
  try {
    res = await moduleGet(r.socket, r.item, apiPath(r, path), JSON_ACCEPT);
  } catch (err) {
    throw new ToolError(`Error: GitHub API request for ${r.label} failed through the auth module (${err instanceof Error ? err.message : String(err)}).`);
  }
  if (res.truncated) throw new ToolError(`Error: the GitHub API answer for ${r.label} was truncated by the auth module.`);
  return res;
}

/** The body of a 200 answer; a truncated answer or any other status is a sync failure. */
function check(r: ModuleRepo, path: string, res: ModuleResponse): Buffer {
  if (res.truncated) throw fail(r, `answer to ${apiPath(r, path)} was truncated`);
  if (res.status === 200) return res.body;
  let message = '';
  try {
    message = String(JSON.parse(res.body.toString('utf8')).message ?? '');
  } catch {
    // not JSON: the status alone
  }
  throw fail(r, `GitHub answered ${res.status}${message ? `: ${message.slice(0, 200)}` : ''}`);
}

function parse<T>(r: ModuleRepo, path: string, body: Buffer): T {
  try {
    return JSON.parse(body.toString('utf8')) as T;
  } catch {
    throw fail(r, `answer to ${apiPath(r, path)} is not JSON`);
  }
}

const getJson = async <T>(r: ModuleRepo, path: string): Promise<T> => parse<T>(r, path, check(r, path, await get(r, path)));

/** GitHub commit sha of a branch, tag or sha; undefined when GitHub does not know the ref. */
async function commitSha(r: ModuleRepo, ref: string): Promise<string | undefined> {
  const path = `/commits/${ref.split('/').map(encodeURIComponent).join('/')}`;
  const res = await get(r, path, 'application/vnd.github.sha');
  if (!res.truncated && (res.status === 404 || res.status === 422)) return undefined;
  const sha = check(r, path, res).toString('utf8').trim();
  if (!SHA.test(sha)) throw fail(r, `answer to ${apiPath(r, path)} is not a commit sha`);
  return sha;
}

/** Object ids among `shas` that the mirror already has. */
async function present(r: ModuleRepo, shas: string[]): Promise<Set<string>> {
  const have = new Set<string>();
  if (!shas.length) return have;
  const out = await runGit([...r.git, 'cat-file', '--batch-check'], { input: shas.join('\n') + '\n' });
  for (const line of out.toString('utf8').split('\n')) {
    const [sha, kind] = line.split(' ');
    if (sha && kind && kind !== 'missing') have.add(sha);
  }
  return have;
}

function entry(r: ModuleRepo, e: GhEntry, name: string): Entry {
  const { mode, type, sha } = e;
  if (
    typeof sha !== 'string' || !SHA.test(sha) || (type !== 'blob' && type !== 'tree' && type !== 'commit') ||
    typeof mode !== 'string' || !/^[0-7]{5,6}$/.test(mode) || !name || name.includes('/') || name.includes('\0')
  ) {
    throw fail(r, 'unexpected tree entry in the answer');
  }
  return { mode, type, sha, name };
}

/** Tree sha -> its direct entries, for every tree under `root` the mirror may need. */
async function readTrees(r: ModuleRepo, root: string): Promise<Map<string, Entry[]>> {
  const path = `/git/trees/${root}?recursive=1`;
  const res = await get(r, path);
  const flat = res.truncated ? undefined : parse<GhTree>(r, path, check(r, path, res));
  const trees = new Map<string, Entry[]>();
  if (flat && !flat.truncated && Array.isArray(flat.tree)) {
    // A subtree that occurs twice (same sha) is filled from its first path only.
    const canonical = new Map<string, string>([[root, '']]);
    const byPath = new Map<string, string>([['', root]]);
    trees.set(root, []);
    for (const e of flat.tree) {
      if (e.type !== 'tree' || typeof e.path !== 'string' || typeof e.sha !== 'string') continue;
      byPath.set(e.path, e.sha);
      if (!canonical.has(e.sha)) {
        canonical.set(e.sha, e.path);
        trees.set(e.sha, []);
      }
    }
    for (const e of flat.tree) {
      if (typeof e.path !== 'string') throw fail(r, 'unexpected tree entry in the answer');
      const slash = e.path.lastIndexOf('/');
      const parentPath = slash < 0 ? '' : e.path.slice(0, slash);
      const parent = byPath.get(parentPath);
      if (parent === undefined) throw fail(r, 'unexpected tree entry in the answer');
      if (canonical.get(parent) === parentPath) trees.get(parent)!.push(entry(r, e, e.path.slice(slash + 1)));
    }
    return trees;
  }
  // GitHub (or the module's answer cap) truncated the recursive listing: walk tree by tree, skipping known subtrees.
  const queue = [root];
  while (queue.length) {
    const sha = queue.shift()!;
    if (trees.has(sha) || (sha !== root && (await present(r, [sha])).has(sha))) continue;
    const t = await getJson<GhTree>(r, `/git/trees/${sha}`);
    if (!Array.isArray(t.tree) || t.truncated) throw fail(r, `tree ${sha} listing is incomplete`);
    const entries = t.tree.map((e) => entry(r, e, typeof e.path === 'string' ? e.path : ''));
    trees.set(sha, entries);
    for (const e of entries) if (e.type === 'tree') queue.push(e.sha);
  }
  return trees;
}

async function fetchSingleBlob(r: ModuleRepo, sha: string): Promise<boolean> {
  const path = `/git/blobs/${sha}`;
  let res = await get(r, path, 'application/vnd.github.raw+json');
  if (res.truncated && r.socket) {
    // Fall back to `http-stream` (up to the in-memory ceiling, utils/limits.ts) for blobs over the `http` op answer.
    const streamed = await moduleGetStream(r.socket, r.item, apiPath(r, path), 'application/vnd.github.raw+json').catch(() => undefined);
    if (!streamed || streamed.truncated) return false;
    res = streamed;
  } else if (res.truncated) {
    return false;
  }
  const body = check(r, path, res);
  const id = (await runGit([...r.git, 'hash-object', '-w', '--no-filters', '--stdin'], { input: body })).toString('utf8').trim();
  if (id !== sha) throw fail(r, `blob ${sha} came back as ${id}`);
  return true;
}

/** On-demand fetch for a blob that was previously absent from an already-mirrored tree. */
export async function fetchMissingBlob(r: ModuleRepo, sha: string): Promise<boolean> {
  if (!SHA.test(sha)) return false;
  if ((await present(r, [sha])).has(sha)) return true;
  return fetchSingleBlob(r, sha);
}

async function fetchBlobs(r: ModuleRepo, shas: string[]): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < shas.length) {
      const sha = shas[next++]!;
      try {
        await fetchSingleBlob(r, sha);
      } catch (err) {
        next = shas.length; // stop the other workers
        throw err;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(BLOB_CONCURRENCY, shas.length) }, worker));
}

/** Makes the tree `root` (and everything under it) present in the mirror, with GitHub's ids. */
async function syncTree(r: ModuleRepo, root: string): Promise<void> {
  if ((await present(r, [root])).has(root)) return;
  const trees = await readTrees(r, root);
  const have = await present(r, [...trees.keys()]);
  const blobs = new Set<string>();
  for (const [sha, entries] of trees) {
    if (!have.has(sha)) for (const e of entries) if (e.type === 'blob') blobs.add(e.sha);
  }
  const haveBlobs = await present(r, [...blobs]);
  await fetchBlobs(r, [...blobs].filter((b) => !haveBlobs.has(b)));
  const writeTree = async (sha: string): Promise<void> => {
    if (have.has(sha)) return;
    const entries = trees.get(sha);
    if (!entries) throw fail(r, `tree ${sha} is missing from the answer`);
    for (const e of entries) if (e.type === 'tree') await writeTree(e.sha);
    // --missing: gitlinks and oversized blobs have no object here; the id check below still proves the tree.
    const input = entries.map((e) => `${e.mode} ${e.type} ${e.sha}\t${e.name}\0`).join('');
    const id = (await runGit([...r.git, 'mktree', '-z', '--missing'], { input })).toString('utf8').trim();
    if (id !== sha) throw fail(r, `rebuilt tree ${id} does not match GitHub's ${sha}`);
    have.add(sha);
  };
  await writeTree(root);
}

/** Mirrors GitHub commit `gh`'s tree and returns the local snapshot commit (no parents, fixed identity and date). */
async function syncCommit(r: ModuleRepo, gh: string): Promise<string> {
  const c = await getJson<{ tree?: { sha?: unknown } }>(r, `/git/commits/${gh}`);
  const tree = c.tree?.sha;
  if (typeof tree !== 'string' || !SHA.test(tree)) throw fail(r, 'the commit answer has no tree sha');
  await syncTree(r, tree);
  const out = await runGit([...r.git, 'commit-tree', '--no-gpg-sign', '-m', `GitHub commit ${gh}`, tree], { env: SNAPSHOT_ENV });
  return out.toString('utf8').trim();
}

/** Syncs the default branch into refs/heads/<branch> and points HEAD at it; `seen.upstream` gets GitHub's head sha. */
export async function syncDefaultBranch(r: ModuleRepo, seen: { upstream?: string } = {}): Promise<void> {
  const root = await get(r, '');
  if (!root.truncated && root.status === 404) throw new RepoGone(`Error: ${r.label} is not on GitHub (404).`);
  const meta = parse<{ default_branch?: unknown }>(r, '', check(r, '', root));
  const branch = meta.default_branch;
  if (typeof branch !== 'string' || !isSafeRef(branch)) throw fail(r, 'the repository answer has no usable default_branch');
  const gh = await commitSha(r, branch);
  if (!gh) throw fail(r, `default branch ${branch} not found`);
  seen.upstream = gh;
  const local = await syncCommit(r, gh);
  await runGit([...r.git, 'update-ref', `refs/heads/${branch}`, local]);
  await runGit([...r.git, 'symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
}

/** A ref the mirror does not have (tag, other branch, GitHub sha): local snapshot commit, or undefined if unknown. */
export async function resolveModuleRef(r: ModuleRepo, ref: string): Promise<string | undefined> {
  if (!isSafeRef(ref)) return undefined;
  const gh = await commitSha(r, ref);
  return gh && syncCommit(r, gh);
}

/** The GitHub commit a local snapshot mirrors, read from its "GitHub commit <sha>" message. */
export async function mirroredCommit(git: string[], sha: string): Promise<string | undefined> {
  const out = await runGit([...git, 'log', '-1', '--format=%s', sha]).catch(() => undefined);
  return /^GitHub commit ([0-9a-f]{40})$/.exec(out?.toString('utf8').trim() ?? '')?.[1];
}

/** Reads committer (or author) ISO-8601 timestamp for a GitHub commit SHA via auth-mediation. */
export async function commitTimestamp(r: ModuleRepo, ghSha: string): Promise<string | undefined> {
  if (!SHA.test(ghSha)) return undefined;
  const c = await getJson<{ committer?: { date?: unknown }; author?: { date?: unknown } }>(r, `/git/commits/${ghSha}`).catch(() => undefined);
  const date = c?.committer?.date ?? c?.author?.date;
  return typeof date === 'string' && date.trim() ? date.trim() : undefined;
}
