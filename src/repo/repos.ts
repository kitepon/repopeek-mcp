/**
 * Repository sources: allowlist gate, local paths, github bare clones, module-mode mirrors and the periodic fetch loop.
 */

import { mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { matchesAllowlist, REPO_NAME, type Config } from './config.js';
import { githubCredentialEnv, runGit, ToolError } from './git.js';
import { commitTimestamp, fetchMissingBlob, mirroredCommit, moduleApiGet, RepoGone, resolveModuleRef, syncDefaultBranch, type ModuleRepo } from './module-sync.js';

export type SourceMode = 'local' | 'github' | 'module';

export type RepoSource = {
  name: string;
  mode: SourceMode;
  /** Leading git arguments that select the repository. */
  git: string[];
  /** Module mode: a ref the mirror lacks, synced on demand; resolves the local commit sha or undefined. */
  resolveRef?: (ref: string) => Promise<string | undefined>;
  /** Module mode: the GitHub commit a local snapshot mirrors. */
  mirrorOf?: (sha: string) => Promise<string | undefined>;
  /** Module/github mode: refresh default branch from upstream before reading. */
  refresh?: () => Promise<void>;
  /** Module mode: fetch a blob that was previously absent from an already-mirrored tree. */
  fetchMissingBlob?: (sha: string) => Promise<boolean>;
  /** Module mode: read committer ISO-8601 timestamp for a GitHub commit SHA. */
  commitDate?: (ghSha: string) => Promise<string | undefined>;
  /** Module mode: the last default-branch sync failed, so the mirror may be behind GitHub. */
  stale?: SyncFailure;
  /** Module/github mode: GET a GitHub REST path under /repos/<owner>/<name> (e.g. "/pulls?state=open"). Absent for local mode. */
  api?: (path: string) => Promise<{ status: number; body: Buffer }>;
};

const API_TIMEOUT_MS = 30_000;

/** Github mode REST GET; GITHUB_TOKEN (the same credential seam as clone/fetch) goes only in the Authorization header. */
async function githubApiGet(base: string, name: string, path: string): Promise<{ status: number; body: Buffer }> {
  const token = process.env.GITHUB_TOKEN;
  try {
    const res = await fetch(`${base}/repos/${name}${path}`, {
      headers: { accept: 'application/vnd.github+json', 'user-agent': 'repopeek-mcp', ...(token ? { authorization: `Bearer ${token}` } : {}) },
      redirect: 'error',
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    return { status: res.status, body: Buffer.from(await res.arrayBuffer()) };
  } catch (err) {
    throw new ToolError(`Error: GitHub API request for ${name} failed (${err instanceof Error ? err.message : String(err)}).`);
  }
}

/** When the last sync failed, why, and GitHub's head sha if the sync got that far. */
export type SyncFailure = { at: string; error: string; upstream?: string };

export type RepoListing = { name: string; mode: SourceMode; defaultBranch?: string; error?: string; github?: string; stale?: SyncFailure };

const CLONE_TIMEOUT_MS = 30 * 60_000;

export class RepoRegistry {
  private readonly clones = new Map<string, Promise<void>>();
  private readonly syncs = new Map<string, Promise<void>>();
  private readonly failures = new Map<string, SyncFailure>();
  private readonly cloneUrl: (name: string) => string;
  private readonly apiBase: string;

  constructor(
    private readonly cfg: Config,
    /** Tests only: where github mode clones from and sends REST calls. */
    opts: { cloneUrl?: (name: string) => string; apiBase?: string } = {}
  ) {
    this.cloneUrl = opts.cloneUrl ?? ((name) => `https://github.com/${name}.git`);
    this.apiBase = opts.apiBase ?? 'https://api.github.com';
  }

  async resolve(name: string): Promise<RepoSource> {
    if (!this.cfg.allowed.length) throw new ToolError('Error: no repositories are allowed (ALLOWED_REPOS is empty).');
    if (!REPO_NAME.test(name)) throw new ToolError(`Error: repo must be "owner/name", got "${name}".`);
    const entry = matchesAllowlist(this.cfg.allowed, name);
    if (!entry) {
      throw new ToolError(`Error: repository "${name}" is not in ALLOWED_REPOS. Call list_repos to see what is available.`);
    }
    const canonical = entry.endsWith('/*') ? name : entry;
    const local = this.cfg.localRepos.get(name.toLowerCase());
    if (local) {
      // The operator named this path, so git's ownership check must not refuse a mount owned by another uid.
      const git = ['-c', `safe.directory=${local}`, '-C', local];
      await runGit([...git, 'rev-parse', '--git-dir']).catch(() => {
        throw new ToolError(`Error: the local source for ${canonical} is not a readable git repository (check REPOPEEK_LOCAL_REPOS).`);
      });
      return { name: canonical, mode: 'local', git };
    }
    const dir = this.cloneDir(name);
    if (this.modeOf(name) === 'module') {
      const repo = this.moduleRepo(canonical);
      const synced = await runGit([...repo.git, 'rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).then(() => true, () => false);
      if (!synced) await this.syncModule(canonical);
      return {
        name: canonical,
        mode: 'module',
        git: repo.git,
        resolveRef: (ref) => resolveModuleRef(repo, ref),
        mirrorOf: (sha) => mirroredCommit(repo.git, sha),
        refresh: () => this.syncModule(canonical),
        fetchMissingBlob: (sha) => fetchMissingBlob(repo, sha),
        commitDate: (ghSha) => commitTimestamp(repo, ghSha),
        stale: this.failures.get(canonical.toLowerCase()),
        api: (path) => moduleApiGet(repo, path),
      };
    }
    await this.ensureClone(canonical, dir);
    return {
      name: canonical,
      mode: 'github',
      git: ['-C', dir],
      api: (path) => githubApiGet(this.apiBase, canonical, path),
      refresh: async () => {
        await runGit(
          ['-C', dir, 'fetch', '--quiet', '--prune', 'origin', '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'],
          { env: githubCredentialEnv(), timeoutMs: CLONE_TIMEOUT_MS }
        );
      },
    };
  }

  /** Syncs one module-mode repo's default branch (one in flight per repo); throws the ToolError text on failure. */
  syncModule(name: string): Promise<void> {
    const key = name.toLowerCase();
    let p = this.syncs.get(key);
    if (!p) {
      const dir = this.cloneDir(name);
      p = (async () => {
        const repo = this.moduleRepo(name);
        if (!(await stat(join(dir, 'HEAD')).then(() => true, () => false))) {
          await mkdir(dirname(dir), { recursive: true });
          await runGit(['init', '--bare', '--quiet', dir]);
        }
        const seen: { upstream?: string } = {};
        try {
          await syncDefaultBranch(repo, seen);
          this.failures.delete(key);
        } catch (err) {
          const error = err instanceof Error ? err.message.replace(/^Error: /, '') : String(err);
          this.failures.set(key, { at: new Date().toISOString(), error, upstream: seen.upstream });
          throw err;
        }
      })().finally(() => this.syncs.delete(key));
      this.syncs.set(key, p);
    }
    return p;
  }

  private modeOf(name: string): SourceMode {
    const lower = name.toLowerCase();
    if (this.cfg.localRepos.has(lower)) return 'local';
    return this.cfg.moduleItems.has(lower.split('/')[0]!) ? 'module' : 'github';
  }

  private moduleRepo(name: string): ModuleRepo {
    const [owner, repo] = name.split('/') as [string, string];
    // The name becomes a segment of the module path: "." or ".." would leave the repository.
    if (/^\.+$/.test(repo)) throw new ToolError(`Error: repo must be "owner/name", got "${name}".`);
    const mod = this.cfg.moduleItems.get(owner.toLowerCase())!;
    return {
      label: name,
      owner: mod.owner,
      repo,
      item: mod.item,
      socket: this.cfg.authSocket,
      git: ['-C', this.cloneDir(name)],
    };
  }

  /** Every repo a caller can use now, plus the owner/* patterns. */
  async list(): Promise<{ repos: RepoListing[]; patterns: string[] }> {
    const names = new Map<string, string>(); // lower -> display
    for (const e of this.cfg.allowed) if (!e.endsWith('/*')) names.set(e.toLowerCase(), e);
    for (const n of this.cfg.localRepos.keys()) {
      if (!names.has(n) && matchesAllowlist(this.cfg.allowed, n)) names.set(n, n);
    }
    for (const n of await this.clonedNames()) if (!names.has(n)) names.set(n, n);
    const repos = await Promise.all(
      [...names.values()].map(async (name): Promise<RepoListing> => {
        const mode = this.modeOf(name);
        try {
          const src = await this.resolve(name);
          const head = await runGit([...src.git, 'symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => undefined);
          const github = await src.mirrorOf?.('HEAD');
          return { name, mode, defaultBranch: head?.toString('utf8').trim() || 'HEAD (detached)', github, stale: src.stale };
        } catch (err) {
          return { name, mode, error: err instanceof Error ? err.message.replace(/^Error: /, '') : String(err) };
        }
      })
    );
    return { repos, patterns: this.cfg.allowed.filter((e) => e.endsWith('/*')) };
  }

  /**
   * Clones missing explicit github repos and fetches every allowed github clone; syncs every explicit or on-disk
   * module-mode repo. Errors are logged, not thrown.
   */
  async syncAll(): Promise<void> {
    const explicit = this.cfg.allowed.filter((e) => !e.endsWith('/*') && this.modeOf(e) !== 'local');
    const onDisk = await this.clonedNames();
    for (const name of explicit.filter((n) => this.modeOf(n) === 'github')) {
      await this.ensureClone(name, this.cloneDir(name)).catch((err) => console.error(`[repopeek] ${err.message}`));
    }
    const modules = new Map<string, string>();
    for (const name of [...explicit, ...onDisk]) if (this.modeOf(name) === 'module') modules.set(name.toLowerCase(), name);
    for (const name of modules.values()) {
      await this.syncModule(name).catch(async (err) => {
        console.error(`[repopeek] ${err instanceof Error ? err.message : String(err)}`);
        // The mirror is a cache of a repo GitHub no longer serves: drop it so it leaves list_repos and the loop.
        if (err instanceof RepoGone) {
          await rm(this.cloneDir(name), { recursive: true, force: true });
          this.failures.delete(name.toLowerCase());
        }
      });
    }
    for (const name of onDisk.filter((n) => this.modeOf(n) === 'github')) {
      await runGit(
        ['-C', this.cloneDir(name), 'fetch', '--quiet', '--prune', 'origin', '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'],
        { env: githubCredentialEnv(), timeoutMs: CLONE_TIMEOUT_MS }
      ).catch((err) => console.error(`[repopeek] fetch ${name} failed: ${err.message}`));
    }
  }

  /** Runs syncAll now and every REPOPEEK_FETCH_INTERVAL_SEC (0 = once). Returns a stop function. */
  startFetchLoop(): () => void {
    let running = false;
    const tick = () => {
      if (running) return;
      running = true;
      void this.syncAll().finally(() => {
        running = false;
      });
    };
    tick();
    if (!this.cfg.fetchIntervalSec) return () => undefined;
    const timer = setInterval(tick, this.cfg.fetchIntervalSec * 1000);
    timer.unref();
    return () => clearInterval(timer);
  }

  private cloneDir(name: string): string {
    const [owner, repo] = name.toLowerCase().split('/');
    return join(this.cfg.dataDir, 'repos', owner!, `${repo}.git`);
  }

  /** Lower-cased names of github clones and module mirrors on disk that are still allowed and not local. */
  private async clonedNames(): Promise<string[]> {
    const root = join(this.cfg.dataDir, 'repos');
    const out: string[] = [];
    for (const owner of await readdir(root).catch(() => [] as string[])) {
      for (const entry of await readdir(join(root, owner)).catch(() => [] as string[])) {
        if (!entry.endsWith('.git')) continue;
        const name = `${owner}/${entry.slice(0, -4)}`;
        if (REPO_NAME.test(name) && matchesAllowlist(this.cfg.allowed, name) && !this.cfg.localRepos.has(name)) out.push(name);
      }
    }
    return out;
  }

  private ensureClone(name: string, dir: string): Promise<void> {
    const key = name.toLowerCase();
    let p = this.clones.get(key);
    if (!p) {
      p = this.clone(name, dir);
      this.clones.set(key, p);
      p.catch(() => this.clones.delete(key)); // a failed clone is retried by the next call
    }
    return p;
  }

  private async clone(name: string, dir: string): Promise<void> {
    if (await stat(join(dir, 'HEAD')).then(() => true, () => false)) return;
    await mkdir(dirname(dir), { recursive: true });
    const tmp = `${dir}.tmp-${randomBytes(4).toString('hex')}`;
    try {
      await runGit(['clone', '--bare', '--quiet', '--', this.cloneUrl(name), tmp], {
        env: githubCredentialEnv(),
        timeoutMs: CLONE_TIMEOUT_MS,
      });
      await rename(tmp, dir);
    } catch (err) {
      await rm(tmp, { recursive: true, force: true });
      console.error(`[repopeek] clone ${name} failed: ${err instanceof Error ? err.message : String(err)}`);
      throw new ToolError(`Error: could not clone ${name} from GitHub (missing, private without GITHUB_TOKEN, or network error).`);
    }
  }
}
