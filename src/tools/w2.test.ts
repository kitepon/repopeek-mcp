import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { loadConfig } from '../repo/config.js';
import { RepoRegistry } from '../repo/repos.js';
import { rasterInfo, rasterizeSvg } from './image.js';
import { registerTools } from './register.js';
import { checksVerdict } from './tools.js';
import { MEMORY_READ_MAX_BYTES } from '../utils/limits.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd }).toString();

// Minimal baseline JPEG header: SOI, APP0 (JFIF), SOF0 with height 30 and width 40.
const JPEG = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x1e, 0x00, 0x28, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0xff, 0xd9,
]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="48" height="32"><rect width="48" height="32" fill="#e33"/></svg>';
const HUGE_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="100000" height="50000"><rect width="100000" height="50000" fill="#3e3"/></svg>';

const root = mkdtempSync(join(tmpdir(), 'repopeek-w2-'));
const work = join(root, 'work');
const png = (await rasterizeSvg(Buffer.from(SVG), 2048)).png;
// A real image on the server's disk: an SVG that names it by absolute path (or URL) must not draw it.
const outsidePng = join(root, 'outside.png');
writeFileSync(outsidePng, png);
const EXTERNAL_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="20" height="20">' +
  `<image href="${outsidePng}" width="20" height="20"/><image xlink:href="file://${outsidePng}" width="20" height="20"/>` +
  '<image xlink:href="https://example.com/x.png" width="20" height="20"/></svg>';
const EMPTY_20 = (await rasterizeSvg(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"/>'), 2048)).png;
const files: Record<string, string | Buffer> = {
  'assets/icon.png': png,
  'assets/photo.jpg': JPEG,
  'assets/icon.svg': SVG,
  'assets/huge.svg': HUGE_SVG,
  'assets/external.svg': EXTERNAL_SVG,
  'assets/broken.svg': 'not an svg at all',
  'assets/my-secret.png': png,
  'README.md': '# fixture\n',
  'assets/over.png': Buffer.alloc(MEMORY_READ_MAX_BYTES + 1),
};
for (const [p, body] of Object.entries(files)) {
  mkdirSync(dirname(join(work, p)), { recursive: true });
  writeFileSync(join(work, p), body);
}
git(root, 'init', '-q', work);
git(work, 'add', '-A');
git(work, 'commit', '-qm', 'fixture');
const bare = join(root, 'origin.git');
git(root, 'clone', '-q', '--bare', work, bare);

type Block = { type: string; text?: string; data?: string; mimeType?: string };
type Result = { content: Block[]; isError?: boolean };

async function connect(env: Record<string, string>, apiBase?: string) {
  const cfg = loadConfig({ REPOPEEK_DATA_DIR: join(root, `data-${Math.random()}`), ...env });
  const registry = new RepoRegistry(cfg, { cloneUrl: () => bare, apiBase });
  const server = new McpServer({ name: 'test', version: '0' });
  registerTools(server, { cfg, registry });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as Result;
    return { ...r, text: r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n') };
  };
  return Object.assign(call, { listTools: () => client.listTools() });
}

const LOCAL = { ALLOWED_REPOS: 'fix/repo', REPOPEEK_LOCAL_REPOS: `fix/repo=${work}` };

test('rasterInfo reads PNG, JPEG and WebP natural sizes and rejects other bytes', () => {
  assert.deepEqual(rasterInfo(png), { mime: 'image/png', width: 48, height: 32 });
  assert.deepEqual(rasterInfo(JPEG), { mime: 'image/jpeg', width: 40, height: 30 });
  const vp8x = Buffer.alloc(30);
  vp8x.write('RIFF', 0, 'latin1');
  vp8x.write('WEBPVP8X', 8, 'latin1');
  vp8x.writeUIntLE(639, 24, 3);
  vp8x.writeUIntLE(479, 27, 3);
  assert.deepEqual(rasterInfo(vp8x), { mime: 'image/webp', width: 640, height: 480 });
  assert.equal(rasterInfo(Buffer.from('GIF89a......')), undefined);
  assert.equal(rasterInfo(Buffer.from([0xff, 0xd8, 0x00])), undefined);
});

test('read_image returns one image block plus a text line with natural size and bytes', async () => {
  const call = await connect(LOCAL);
  const p = await call('read_image', { repo: 'fix/repo', path: 'assets/icon.png' });
  assert.equal(p.isError, undefined);
  const img = p.content.find((c) => c.type === 'image')!;
  assert.equal(img.mimeType, 'image/png');
  assert.deepEqual(Buffer.from(img.data!, 'base64'), png);
  assert.match(p.text, new RegExp(`^fix/repo@main \\([0-9a-f]{7}\\) assets/icon\\.png image/png 48x32 ${png.length} bytes$`));

  const j = await call('read_image', { repo: 'fix/repo', path: 'assets/photo.jpg' });
  assert.match(j.text, /image\/jpeg 40x30 41 bytes$/);

  const s = await call('read_image', { repo: 'fix/repo', path: 'assets/icon.svg' });
  assert.equal(s.content.find((c) => c.type === 'image')!.mimeType, 'image/png');
  assert.match(s.text, /assets\/icon\.svg image\/svg\+xml 48x32 \d+ bytes; rendered as image\/png 48x32 \d+ bytes$/);
});

test('read_image caps huge SVG sizes, never loads external hrefs, and refuses secrets, non-images and oversize files', async () => {
  const call = await connect(LOCAL);
  const huge = await call('read_image', { repo: 'fix/repo', path: 'assets/huge.svg' });
  assert.match(huge.text, /image\/svg\+xml 100000x50000 \d+ bytes; rendered as image\/png 2048x1024 /);

  const ext = await call('read_image', { repo: 'fix/repo', path: 'assets/external.svg' });
  assert.equal(ext.isError, undefined);
  const extPng = Buffer.from(ext.content.find((c) => c.type === 'image')!.data!, 'base64');
  assert.deepEqual(rasterInfo(extPng), { mime: 'image/png', width: 20, height: 20 });
  assert.deepEqual(extPng, EMPTY_20, 'external images must not be drawn');

  const secret = await call('read_image', { repo: 'fix/repo', path: 'assets/my-secret.png' });
  assert.equal(secret.isError, true);
  assert.match(secret.text, /secret-file pattern/);
  assert.ok(!secret.content.some((c) => c.type === 'image'));

  const text = await call('read_image', { repo: 'fix/repo', path: 'README.md' });
  assert.equal(text.isError, true);
  assert.match(text.text, /not a PNG, JPEG, WebP or SVG image/);

  const broken = await call('read_image', { repo: 'fix/repo', path: 'assets/broken.svg' });
  assert.equal(broken.isError, true);
  assert.match(broken.text, /not a renderable SVG/);

  const over = await call('read_image', { repo: 'fix/repo', path: 'assets/over.png' });
  assert.equal(over.isError, true);
  assert.match(over.text, /is 104857601 bytes, over the 104857600-byte in-memory ceiling/);

  const traversal = await call('read_image', { repo: 'fix/repo', path: '../etc/passwd' });
  assert.equal(traversal.isError, true);
});

test('read_image supports batch paths[], optional path/paths schema, XOR validation, and partial per-file errors', async () => {
  const call = await connect(LOCAL);
  const { tools } = await call.listTools();
  const schema = tools.find((t) => t.name === 'read_image')!.inputSchema;
  assert.deepEqual(schema.required, ['repo']);
  assert.ok(schema.properties && 'path' in schema.properties && 'paths' in schema.properties);

  const batch = await call('read_image', { repo: 'fix/repo', paths: ['assets/icon.png', 'assets/photo.jpg', 'assets/icon.svg'] });
  assert.equal(batch.isError, undefined);
  const images = batch.content.filter((c) => c.type === 'image');
  assert.equal(images.length, 3);
  assert.equal(images[0]!.mimeType, 'image/png');
  assert.equal(images[1]!.mimeType, 'image/jpeg');
  assert.equal(images[2]!.mimeType, 'image/png');
  assert.match(batch.text, /assets\/icon\.png image\/png 48x32/);
  assert.match(batch.text, /assets\/photo\.jpg image\/jpeg 40x30/);
  assert.match(batch.text, /assets\/icon\.svg image\/svg\+xml 48x32/);

  // Partial failure: succeeding images returned alongside text error blocks, isError unset
  const partial = await call('read_image', { repo: 'fix/repo', paths: ['assets/icon.png', 'assets/my-secret.png', 'assets/missing.png', 'assets/photo.jpg'] });
  assert.equal(partial.isError, undefined);
  assert.equal(partial.content.filter((c) => c.type === 'image').length, 2);
  assert.match(partial.text, /assets\/my-secret\.png: Error: .*secret-file pattern/);
  assert.match(partial.text, /assets\/missing\.png: Error: "assets\/missing\.png" not found/);

  // All-failing batch: isError true, zero image blocks
  const allFail = await call('read_image', { repo: 'fix/repo', paths: ['assets/my-secret.png', 'README.md'] });
  assert.equal(allFail.isError, true);
  assert.equal(allFail.content.filter((c) => c.type === 'image').length, 0);

  // XOR validation
  const both = await call('read_image', { repo: 'fix/repo', path: 'assets/icon.png', paths: ['assets/photo.jpg'] });
  assert.equal(both.isError, true);
  assert.match(both.text, /pass either path or paths, not both/);

  const emptyPaths = await call('read_image', { repo: 'fix/repo', paths: [] });
  assert.equal(emptyPaths.isError, true);
  assert.match(emptyPaths.text, /paths must contain at least one image file path/);

  const neither = await call('read_image', { repo: 'fix/repo' });
  assert.equal(neither.isError, true);
  assert.match(neither.text, /path is required/);
});

test('checksVerdict: green, failing, pending, none', () => {
  const done = { status: 'completed', conclusion: 'success' };
  assert.equal(checksVerdict([], []), 'none');
  assert.equal(checksVerdict([done, { status: 'completed', conclusion: 'skipped' }], [{ state: 'success' }]), 'green');
  assert.equal(checksVerdict([done, { status: 'completed', conclusion: 'failure' }], []), 'failing');
  assert.equal(checksVerdict([done], [{ state: 'error' }]), 'failing');
  assert.equal(checksVerdict([done, { status: 'in_progress', conclusion: null }], []), 'pending');
  assert.equal(checksVerdict([done], [{ state: 'pending' }]), 'pending');
});

test('list_open_pulls and get_commit_checks read the GitHub REST API of a github-mode repo; local mode is refused', async () => {
  const sha = 'a'.repeat(40);
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? '');
    const u = new URL(req.url ?? '/', 'http://x');
    const send = (body: unknown, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (u.pathname === '/repos/fix/repo/pulls') {
      return send([{ number: 7, title: 'Fix it', draft: false, user: { login: 'quolu' }, head: { ref: 'feat', sha }, base: { ref: 'main' }, updated_at: '2026-12-18T00:00:00Z' }]);
    }
    if (u.pathname === `/repos/fix/repo/commits/${sha}/check-runs`) {
      return send({ total_count: 2, check_runs: [
        { name: 'test', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, completed_at: '2026-12-18T00:01:00Z' },
        { name: 'lint', status: 'completed', conclusion: 'success', app: { slug: 'github-actions' }, completed_at: '2026-12-18T00:02:00Z' },
      ] });
    }
    if (u.pathname === `/repos/fix/repo/commits/${sha}/status`) return send({ state: 'pending', statuses: [] });
    return send({ message: 'Not Found' }, 404);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const call = await connect({ ALLOWED_REPOS: 'fix/repo', REPOPEEK_FETCH_INTERVAL_SEC: '0' }, base);
    const pulls = await call('list_open_pulls', { repo: 'fix/repo' });
    assert.equal(pulls.isError, undefined);
    assert.equal(pulls.text, `fix/repo open pull requests: 1\n#7 Fix it  feat -> main  head=${sha}  by quolu  updated 2026-12-18T00:00:00Z`);
    assert.ok(seen.some((s) => s.startsWith('/repos/fix/repo/pulls?state=open&per_page=100&page=1')));

    const checks = await call('get_commit_checks', { repo: 'fix/repo', sha: sha.toUpperCase() });
    assert.equal(checks.isError, undefined);
    assert.match(checks.text, new RegExp(`^fix/repo checks for ${sha}\nverdict: green \\(check_runs=2, statuses=0\\)\ncheck_runs:\n- test  completed/success  app=github-actions`));

    const unknown = await call('get_commit_checks', { repo: 'fix/repo', sha: 'b'.repeat(40) });
    assert.equal(unknown.isError, true);
    assert.match(unknown.text, /GitHub answered 404/);

    const short = await call('get_commit_checks', { repo: 'fix/repo', sha: 'abc1234' });
    assert.equal(short.isError, true);
    assert.match(short.text, /full 40-character commit SHA/);

    const denied = await call('list_open_pulls', { repo: 'other/repo' });
    assert.equal(denied.isError, true);
    assert.match(denied.text, /not in ALLOWED_REPOS/);
  } finally {
    server.close();
  }
  const local = await (await connect(LOCAL))('list_open_pulls', { repo: 'fix/repo' });
  assert.equal(local.isError, true);
  assert.match(local.text, /local source with no GitHub API/);
});
