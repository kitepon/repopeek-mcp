import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerTools } from '../tools/register.js';
import { loadConfig } from './config.js';
import { RepoRegistry } from './repos.js';

// Module mode against a fake auth-module socket that answers the GitHub REST calls from a local repo: no network.
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd });

const root = mkdtempSync(join(tmpdir(), 'repopeek-module-'));
const work = join(root, 'work');
const put = (p: string, body: string | Buffer) => {
  mkdirSync(dirname(join(work, p)), { recursive: true });
  writeFileSync(join(work, p), body);
};
for (const [p, body] of Object.entries({
  'README.md': '# Fixture\nhello needle\n',
  'src/a.ts': 'export const a = "needle";\n',
  'src/deep/b.ts': 'needle deep\n',
  'x/same.txt': 'twin\n',
  'y/same.txt': 'twin\n', // x and y are the same tree object
  'run.sh': '#!/bin/sh\necho hi\n',
  'bin.dat': Buffer.from([0x89, 0x50, 0x00, 0x01]),
  '.env': 'TOKEN=needle\n',
})) put(p, body);
chmodSync(join(work, 'run.sh'), 0o755);
git(root, 'init', '-q', work);
git(work, 'add', '-A');
git(work, 'commit', '-qm', 'one');
git(work, 'tag', 'v1');

type Req = { op: string; name: string; method: string; path: string; headers: Record<string, string> };

/** GitHub REST for repo fix/repo, served from `work`, behind the module's http op wire. */
type FakeOpts = { truncateRecursive?: boolean; refuse?: boolean; truncateBlob?: string; blobStatus?: number; gone?: boolean };
async function fakeModule(opts: FakeOpts = {}) {
  const path = join(mkdtempSync(join(root, 'sock-')), 'repopeek-mcp.sock');
  const seen: Req[] = [];
  const out = (...args: string[]) => git(work, ...args);
  const ok = (body: string | Buffer, status = 200) => ({
    outcome: 'granted', status, headers: {}, body: Buffer.from(body).toString('base64'), truncated: false,
  });
  const json = (v: unknown) => ok(JSON.stringify(v));
  const entries = (sha: string, recursive: boolean) =>
    out('ls-tree', ...(recursive ? ['-r', '-t'] : []), '-z', sha).toString('utf8').split('\0').filter(Boolean).map((l) => {
      const [meta, name] = l.split('\t') as [string, string];
      const [mode, type, s] = meta.split(' ');
      return { path: name, mode, type, sha: s };
    });
  const answer = (req: Req): unknown => {
    if (opts.refuse) return { outcome: 'not-registered' };
    const prefix = '/repos/fix/repo';
    if (req.op !== 'http' || req.method !== 'GET' || !(req.path === prefix || req.path.startsWith(prefix + '/'))) {
      return { outcome: 'denied' };
    }
    const [p, query] = req.path.slice(prefix.length).split('?') as [string, string | undefined];
    let m: RegExpExecArray | null;
    if (p === '') return opts.gone ? ok('{"message":"Not Found"}', 404) : json({ default_branch: 'main' });
    if ((m = /^\/commits\/(.+)$/.exec(p))) {
      try {
        return ok(out('rev-parse', '--verify', '--quiet', `${decodeURIComponent(m[1]!)}^{commit}`).toString('utf8').trim());
      } catch {
        return ok('{"message":"No commit found"}', 422);
      }
    }
    if ((m = /^\/git\/commits\/([0-9a-f]{40})$/.exec(p))) {
      return json({ sha: m[1], tree: { sha: out('rev-parse', `${m[1]}^{tree}`).toString('utf8').trim() } });
    }
    if ((m = /^\/git\/trees\/([0-9a-f]{40})$/.exec(p))) {
      const recursive = query === 'recursive=1';
      if (recursive && opts.truncateRecursive) return json({ sha: m[1], truncated: true, tree: entries(m[1]!, true).slice(0, 2) });
      return json({ sha: m[1], truncated: false, tree: entries(m[1]!, recursive) });
    }
    if ((m = /^\/git\/blobs\/([0-9a-f]{40})$/.exec(p))) {
      if (opts.blobStatus) return ok('{"message":"Server Error"}', opts.blobStatus);
      const body = out('cat-file', 'blob', m[1]!);
      // The module's answer cap: the first bytes only, flagged truncated.
      if (opts.truncateBlob && m[1] === out('rev-parse', 'HEAD:' + opts.truncateBlob).toString('utf8').trim()) {
        return { ...ok(body.subarray(0, 2)), truncated: true };
      }
      return ok(body);
    }
    return ok('{"message":"Not Found"}', 404);
  };
  const server: Server = createServer((sock) => {
    let buf = '';
    sock.on('data', (c) => {
      buf += c.toString();
      if (!buf.includes('\n')) return;
      const req = JSON.parse(buf.split('\n')[0]!) as Req;
      seen.push(req);
      sock.end(JSON.stringify(answer(req)) + '\n');
    });
  });
  await new Promise<void>((r) => server.listen(path, r));
  return { path, server, seen };
}

type Result = { content: { type: string; text?: string }[]; isError?: boolean };

async function connect(socket: string) {
  const cfg = loadConfig({
    ALLOWED_REPOS: 'fix/*',
    REPOPEEK_MODULE_ITEMS: 'fix=github-fix',
    REPOPEEK_AUTH_SOCKET: socket,
    REPOPEEK_DATA_DIR: mkdtempSync(join(root, 'data-')),
  });
  const registry = new RepoRegistry(cfg, { cloneUrl: () => { throw new Error('module mode must not clone'); } });
  const server = new McpServer({ name: 'test', version: '0' });
  registerTools(server, { cfg, registry });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as Result;
    for (const block of r.content) assert.equal(block.type, 'text');
    return { ...r, text: r.content.map((c) => c.text).join('\n') };
  };
  return { call, registry, mirror: join(cfg.dataDir, 'repos', 'fix', 'repo.git') };
}

const blobGets = (seen: Req[]) => seen.filter((r) => r.path.includes('/git/blobs/')).length;

test('module mode mirrors trees and blobs with GitHub ids and serves the tools from the mirror', async (t) => {
  const mod = await fakeModule();
  t.after(() => mod.server.close());
  const { call, registry, mirror } = await connect(mod.path);

  const list = await call('list_files', { repo: 'fix/repo' });
  assert.equal(list.isError, undefined, list.text);
  assert.match(list.text, new RegExp('^fix/repo@main \\(GitHub ' + git(work, 'rev-parse', 'HEAD').toString().trim() + '\\)'));
  assert.match(list.text, /^src\/a\.ts {2}\(\d+ bytes\)$/m);
  assert.doesNotMatch(list.text, /\.env/);
  // Every tree id equals the source's, so the whole snapshot is byte-identical.
  assert.equal(git(mirror, 'rev-parse', 'HEAD^{tree}').toString(), git(work, 'rev-parse', 'HEAD^{tree}').toString());
  assert.match(git(mirror, 'log', '-1', '--format=%s', 'HEAD').toString(), new RegExp(`GitHub commit ${git(work, 'rev-parse', 'HEAD').toString().trim()}`));

  assert.match((await call('read_file', { repo: 'fix/repo', path: 'src/a.ts' })).text, /1\texport const a = "needle";/);
  assert.match((await call('read_file', { repo: 'fix/repo', path: '.env' })).text, /^Error:/);
  assert.match((await call('grep', { repo: 'fix/repo', query: 'needle' })).text, /^src\/deep\/b\.ts:1: needle deep$/m);
  assert.match((await call('list_repos')).text, /fix\/repo {2}default_branch=main {2}github=[0-9a-f]{40} {2}source=module$/m);

  // Only accept and user-agent go out; the item adds the credential. 7 distinct blobs (the twin file once).
  for (const r of mod.seen) {
    assert.deepEqual([r.op, r.name, r.method], ['http', 'github-fix', 'GET']);
    assert.deepEqual(Object.keys(r.headers).sort(), ['accept', 'user-agent']);
  }
  assert.equal(blobGets(mod.seen), 7);

  // A new commit: the next sync fetches only the changed blob.
  put('src/a.ts', 'export const a = "changed";\n');
  git(work, 'commit', '-qam', 'two');
  const before = blobGets(mod.seen);
  await registry.syncAll();
  assert.equal(blobGets(mod.seen) - before, 1);
  assert.match((await call('read_file', { repo: 'fix/repo', path: 'src/a.ts' })).text, /1\texport const a = "changed";/);

  // A ref the mirror lacks is synced on demand; an unknown one is "not found".
  assert.match((await call('read_file', { repo: 'fix/repo', path: 'src/a.ts', ref: 'v1' })).text, /1\texport const a = "needle";/);
  assert.match((await call('read_file', { repo: 'fix/repo', path: 'src/a.ts', ref: 'nope' })).text, /^Error: ref "nope" not found in fix\/repo\.$/);
  assert.match((await call('read_file', { repo: 'fix/repo', path: 'README.md', ref: '../x' })).text, /^Error: ref "\.\.\/x" not found/);
});

test('a truncated recursive tree listing falls back to one tree at a time', async (t) => {
  const mod = await fakeModule({ truncateRecursive: true });
  t.after(() => mod.server.close());
  const { call, mirror } = await connect(mod.path);
  assert.match((await call('read_file', { repo: 'fix/repo', path: 'src/deep/b.ts' })).text, /1\tneedle deep/);
  assert.equal(git(mirror, 'rev-parse', 'HEAD^{tree}').toString(), git(work, 'rev-parse', 'HEAD^{tree}').toString());
  assert.ok(mod.seen.some((r) => /\/git\/trees\/[0-9a-f]{40}$/.test(r.path)), 'per-tree requests');
});

test('a module refusal is a text error', async (t) => {
  const mod = await fakeModule({ refuse: true });
  t.after(() => mod.server.close());
  const { call } = await connect(mod.path);
  const r = await call('list_files', { repo: 'fix/repo' });
  assert.equal(r.isError, true);
  assert.match(r.text, /^Error: could not sync fix\/repo through the auth module \(/);
});

test('a blob over the module answer cap stays out of the mirror; the rest syncs and the tools name it', async (t) => {
  const mod = await fakeModule({ truncateBlob: 'src/deep/b.ts' });
  t.after(() => mod.server.close());
  const { call, mirror } = await connect(mod.path);
  const list = await call('list_files', { repo: 'fix/repo' });
  assert.equal(list.isError, undefined, list.text);
  assert.equal(git(mirror, 'rev-parse', 'HEAD^{tree}').toString(), git(work, 'rev-parse', 'HEAD^{tree}').toString());
  assert.match(list.text, /^src\/deep\/b\.ts {2}\(too large to mirror\)$/m);
  assert.match((await call('read_file', { repo: 'fix/repo', path: 'src/a.ts' })).text, /1\texport const a/);
  const big = await call('read_file', { repo: 'fix/repo', path: 'src/deep/b.ts' });
  assert.equal(big.isError, true);
  assert.match(big.text, /^Error: "src\/deep\/b\.ts" at main \(GitHub [0-9a-f]{40}\) is too large to mirror/);
  const g = await call('grep', { repo: 'fix/repo', query: 'needle' });
  assert.match(g.text, /^README\.md:2: hello needle$/m);
  assert.match(g.text, /^\[not searched, too large to mirror: src\/deep\/b\.ts\]$/m);
});

test('a failed sync keeps serving the old snapshot but labels it stale with the GitHub sha', async (t) => {
  const opts: FakeOpts = {};
  const mod = await fakeModule(opts);
  t.after(() => mod.server.close());
  const { call, registry } = await connect(mod.path);
  const first = git(work, 'rev-parse', 'HEAD').toString().trim();
  assert.doesNotMatch((await call('list_files', { repo: 'fix/repo' })).text, /WARNING/);
  put('stale.txt', 'new\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'stale');
  const upstream = git(work, 'rev-parse', 'HEAD').toString().trim();
  opts.blobStatus = 500;
  await registry.syncAll();
  const r = await call('read_file', { repo: 'fix/repo', path: 'README.md' });
  assert.match(r.text, new RegExp('^WARNING: stale mirror, GitHub is at ' + upstream + '; the last sync \\(.+\\) failed: could not sync fix/repo'));
  assert.match(r.text, new RegExp('^fix/repo@main \\(GitHub ' + first + '\\) README\\.md', 'm'));
  assert.match((await call('list_repos')).text, new RegExp('github=' + first + '  source=module  WARNING: stale mirror, GitHub is at ' + upstream));
  opts.blobStatus = undefined;
  await registry.syncAll();
  const fresh = await call('read_file', { repo: 'fix/repo', path: 'stale.txt' });
  assert.match(fresh.text, new RegExp('^fix/repo@main \\(GitHub ' + upstream + '\\)'));
});

test('a mirror whose repository GitHub answers 404 for is removed by the sync loop', async (t) => {
  const opts: FakeOpts = {};
  const mod = await fakeModule(opts);
  t.after(() => mod.server.close());
  const { call, registry, mirror } = await connect(mod.path);
  await call('list_files', { repo: 'fix/repo' });
  assert.match((await call('list_repos')).text, /fix\/repo/);
  opts.gone = true;
  await registry.syncAll();
  assert.equal(existsSync(mirror), false);
  assert.match((await call('list_repos')).text, /\(none yet\)/);
});
