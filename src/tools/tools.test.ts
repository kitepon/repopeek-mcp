import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DIAGRAM_FILE_EXT, loadConfig } from '../repo/config.js';
import { RepoRegistry } from '../repo/repos.js';
import { registerTools } from './register.js';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'init.defaultBranch=main', ...args], { cwd }).toString();

const root = mkdtempSync(join(tmpdir(), 'repopeek-test-'));
const work = join(root, 'work');
const files: Record<string, string | Buffer> = {
  'README.md': '# Fixture\nhello needle\n',
  'src/indented.ts': [
    'function demo() {',
    '  let x1 = 1;',
    '    const match1 = "ctx-needle";',
    '  let x2 = 2;',
    '    const match2 = "ctx-needle";',
    '  let x3 = 3;',
    '  let x4 = 4;',
    '  let x5 = 5;',
    '  let x6 = 6;',
    '    const match3 = "ctx-needle";',
    '  return x6;',
    '}',
  ].join('\n') + '\n',
  'src/a.ts': 'export const a = "needle";\nconst b = 2;\n',
  'src/deep/b.ts': 'needle deep\n',
  'src/[id]/page.ts': 'needle bracket\n',
  'long.txt': `needle ${'x'.repeat(1000)}\n`,
  'large.txt': Array.from({ length: 1200 }, (_, i) => `row-${String(i + 1).padStart(4, '0')} ${'a'.repeat(40)}`).join('\n') + '\n',
  'big.txt': Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join('\n') + '\n',
  'bin.dat': Buffer.from([0x89, 0x50, 0x00, 0x01, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65]),
  '.env': 'TOKEN=needle\n',
  '.env.production': 'TOKEN=needle\n',
  'config/server.pem': 'needle\n',
  'config/my-secret.json': '{"needle":1}\n',
  'secrets/plain.txt': 'needle\n',
  'keys/id_rsa': 'needle\n',
  'credentials.json': '{"needle":1}\n',
  'node_modules/pkg/index.js': 'needle\n',
  'dist/out.js': 'needle\n',
};
for (const [p, body] of Object.entries(files)) {
  mkdirSync(dirname(join(work, p)), { recursive: true });
  writeFileSync(join(work, p), body);
}
git(root, 'init', '-q', work);
git(work, 'add', '-A');
git(work, 'commit', '-qm', 'fixture');
git(work, 'tag', 'v1');
const bare = join(root, 'origin.git');
git(root, 'clone', '-q', '--bare', work, bare);

type Result = { content: { type: string; text?: string }[]; isError?: boolean };

async function connect(env: Record<string, string>, cloneUrl?: (name: string) => string) {
  const cfg = loadConfig({ REPOPEEK_DATA_DIR: join(root, `data-${Math.random()}`), ...env });
  const registry = new RepoRegistry(cfg, { cloneUrl });
  const server = new McpServer({ name: 'test', version: '0' });
  registerTools(server, { cfg, registry });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  const client = new Client({ name: 'test', version: '0' });
  await client.connect(b);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as Result;
    assert.ok(r.content.length > 0, 'at least one block');
    for (const block of r.content) {
      assert.equal(block.type, 'text', `${name}: only text blocks, got ${block.type}`);
      assert.equal(typeof block.text, 'string');
    }
    return { ...r, text: r.content.map((c) => c.text).join('\n') };
  };
  return { call, registry };
}

const LOCAL = { ALLOWED_REPOS: 'fix/repo', REPOPEEK_LOCAL_REPOS: `fix/repo=${work}` };

test('all five tools return text-only content', async () => {
  const { call } = await connect(LOCAL);
  const repos = await call('list_repos');
  assert.match(repos.text, /fix\/repo {2}default_branch=main {2}source=local/);
  const list = await call('list_files', { repo: 'fix/repo' });
  assert.match(list.text, /^fix\/repo@main \([0-9a-f]{7}\) path=\/ entries=\d+/);
  assert.match(list.text, /^src\/a\.ts {2}\(\d+ bytes\)$/m);
  assert.match(list.text, /^src\/deep\/$/m);
  const read = await call('read_file', { repo: 'fix/repo', path: 'src/a.ts' });
  assert.equal(read.isError, undefined);
  assert.match(read.text, /src\/a\.ts lines 1-2 of 2\n1\texport const a = "needle";\n2\tconst b = 2;$/);
  const many = await call('read_files', { repo: 'fix/repo', paths: ['README.md', 'src/deep/b.ts'] });
  assert.equal(many.content.length, 2);
  assert.match(many.content[1]!.text!, /1\tneedle deep/);
  const hits = await call('grep', { repo: 'fix/repo', query: 'needle' });
  assert.match(hits.text, /^src\/a\.ts:1: export const a = "needle";$/m);
  assert.match(hits.text, /^README\.md:2: hello needle$/m);
});

test('errors are text with isError', async () => {
  const { call } = await connect(LOCAL);
  const missing = await call('read_file', { repo: 'fix/repo', path: 'nope.txt' });
  assert.equal(missing.isError, true);
  assert.match(missing.text, /^Error: "nope.txt" not found at main \([0-9a-f]{7}\)\.$/);
  const dir = await call('read_file', { repo: 'fix/repo', path: 'src' });
  assert.match(dir.text, /is a directory; use list_files/);
  const file = await call('list_files', { repo: 'fix/repo', path: 'README.md' });
  assert.match(file.text, /is a file; use read_file/);
  const badRef = await call('read_file', { repo: 'fix/repo', path: 'README.md', ref: 'nope' });
  assert.match(badRef.text, /^Error: ref "nope" not found in fix\/repo\.$/);
  const invalid = await call('list_files', { repo: 'fix/repo', max_depth: 0 });
  assert.equal(invalid.isError, true);
  const range = await call('read_file', { repo: 'fix/repo', path: 'README.md', start_line: 9 });
  assert.match(range.text, /start_line 9 is past the end of the file \(2 lines\)/);
  const badRegex = await call('grep', { repo: 'fix/repo', query: '(', regex: true });
  assert.equal(badRegex.isError, true);
  assert.match(badRegex.text, /^Error: git failed/);
});

test('ALLOWED_REPOS empty or unset refuses every repo', async () => {
  for (const env of [{}, { ALLOWED_REPOS: '' }, { ALLOWED_REPOS: ' , ', REPOPEEK_LOCAL_REPOS: `fix/repo=${work}` }]) {
    const { call } = await connect(env);
    assert.match((await call('list_repos')).text, /No repositories are allowed/);
    for (const [tool, args] of [
      ['list_files', {}], ['read_file', { path: 'README.md' }], ['read_files', { paths: ['README.md'] }], ['grep', { query: 'needle' }],
    ] as const) {
      const r = await call(tool, { repo: 'fix/repo', ...args });
      assert.equal(r.isError, true);
      assert.equal(r.text, 'Error: no repositories are allowed (ALLOWED_REPOS is empty).');
    }
  }
});

test('owner/* matching is per owner and case-insensitive', async () => {
  const { call } = await connect({ ALLOWED_REPOS: 'fix/*', REPOPEEK_LOCAL_REPOS: `fix/repo=${work},other/repo=${work}` });
  assert.match((await call('list_repos')).text, /fix\/repo {2}default_branch=main[\s\S]*Patterns[^\n]*\nfix\/\*/);
  assert.doesNotMatch((await call('list_repos')).text, /other\/repo/);
  assert.equal((await call('read_file', { repo: 'FIX/Repo', path: 'README.md' })).isError, undefined);
  const other = await call('read_file', { repo: 'other/repo', path: 'README.md' });
  assert.match(other.text, /^Error: repository "other\/repo" is not in ALLOWED_REPOS/);
  const fixx = await call('read_file', { repo: 'fixx/repo', path: 'README.md' });
  assert.equal(fixx.isError, true);
  const syntax = await call('read_file', { repo: '../etc', path: 'README.md' });
  assert.match(syntax.text, /^Error: repo must be "owner\/name"/);
});

test('secret files are absent from list, read and grep; vendor dirs absent from list', async () => {
  const { call } = await connect(LOCAL);
  const list = await call('list_files', { repo: 'fix/repo' });
  for (const s of ['.env', '.env.production', 'server.pem', 'my-secret.json', 'secrets/', 'id_rsa', 'credentials.json', 'node_modules', 'dist/']) {
    assert.ok(!list.text.includes(s), `list leaks ${s}`);
  }
  for (const path of ['.env', '.env.production', 'config/server.pem', 'config/my-secret.json', 'secrets/plain.txt', 'keys/id_rsa', 'credentials.json', 'CONFIG/../.env']) {
    const r = await call('read_file', { repo: 'fix/repo', path });
    assert.equal(r.isError, true, path);
  }
  assert.match((await call('read_file', { repo: 'fix/repo', path: '.env' })).text, /^Error: ".env" matches a secret-file pattern and is blocked\.$/);
  const many = await call('read_files', { repo: 'fix/repo', paths: ['README.md', 'keys/id_rsa'] });
  assert.equal(many.isError, undefined);
  assert.match(many.content[1]!.text!, /^keys\/id_rsa: Error: .*secret-file pattern/);
  const hits = await call('grep', { repo: 'fix/repo', query: 'needle', max_results: 500 });
  for (const s of ['.env', '.pem', 'secret', 'id_rsa', 'credentials.json']) assert.ok(!hits.text.includes(s), `grep leaks ${s}`);
  assert.equal((await call('grep', { repo: 'fix/repo', query: 'needle', path: 'secrets' })).isError, true);
  assert.equal((await call('list_files', { repo: 'fix/repo', path: 'secrets' })).isError, true);
  // explicitly listing a vendor dir works
  assert.match((await call('list_files', { repo: 'fix/repo', path: 'node_modules' })).text, /node_modules\/pkg\/index\.js/);
});

test('".." / absolute path / "-ref" / pathspec magic are rejected', async () => {
  const { call } = await connect(LOCAL);
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['read_file', { path: '../x' }, /".." segments are not allowed/],
    ['read_file', { path: 'src/../../x' }, /".." segments are not allowed/],
    ['read_file', { path: '/etc/passwd' }, /absolute paths are not allowed/],
    ['list_files', { path: '..' }, /".." segments are not allowed/],
    ['grep', { query: 'x', path: '/etc' }, /absolute paths are not allowed/],
    ['grep', { query: 'x', glob: '../*' }, /".." segments are not allowed/],
    ['grep', { query: 'x', glob: ':(exclude)*.md' }, /pathspec magic/],
    ['read_file', { path: 'README.md', ref: '--output=/tmp/x' }, /refs may not start with "-"/],
    ['list_files', { ref: '-h' }, /refs may not start with "-"/],
    ['grep', { query: 'x', ref: '--no-index' }, /refs may not start with "-"/],
    ['read_files', { paths: ['README.md'], ref: '-p' }, /refs may not start with "-"/],
    ['list_files', { ref: 'HEAD:secrets' }, /may not contain ":"/],
    ['grep', { query: 'needle', ref: 'HEAD:secrets' }, /may not contain ":"/],
  ];
  for (const [tool, args, re] of cases) {
    const r = await call(tool, { repo: 'fix/repo', ...args });
    assert.equal(r.isError, true, `${tool} ${JSON.stringify(args)}`);
    assert.match(r.text, re);
  }
  // a query that looks like an option is searched for, not parsed
  assert.equal((await call('grep', { repo: 'fix/repo', query: '--open-files-in-pager=sh' })).isError, undefined);
  // tags work as refs
  assert.match((await call('read_file', { repo: 'fix/repo', path: 'README.md', ref: 'v1' })).text, /^fix\/repo@v1 /);
});

test('caps, explicit max_total_chars, and full untruncated reads over 40k chars', async () => {
  const { call } = await connect({
    ...LOCAL, REPOPEEK_LIST_MAX_ENTRIES: '4', REPOPEEK_GREP_MAX_RESULTS_LIMIT: '3',
    REPOPEEK_GREP_LINE_MAX_CHARS: '20',
  });
  // read_file returns >40k chars untruncated (bounded only by the 100 MiB in-memory ceiling)
  const full = await call('read_file', { repo: 'fix/repo', path: 'large.txt' });
  assert.equal(full.isError, undefined);
  assert.ok(full.text.length > 50_000, `expected >50k chars, got ${full.text.length}`);
  assert.match(full.text, /large\.txt lines 1-1200 of 1200/);
  assert.ok(!full.text.includes('[truncated at'));
  const next = await call('read_file', { repo: 'fix/repo', path: 'big.txt', start_line: 11, end_line: 12 });
  assert.match(next.text, /lines 11-12 of 2000\n11\tline 11\n12\tline 12$/);
  const list = await call('list_files', { repo: 'fix/repo' });
  assert.match(list.text, /entries=4\n/);
  assert.match(list.text, /\[truncated: showing 4 of \d+ entries, shallowest first; pass path, glob, or max_depth to narrow\]$/);
  assert.ok(!list.text.includes('src/deep/'), 'shallowest first');
  const depth = await call('list_files', { repo: 'fix/repo', path: 'src', max_depth: 1 });
  assert.ok(!depth.text.includes('src/deep/b.ts'));
  const grep = await call('grep', { repo: 'fix/repo', query: 'needle', max_results: 99 });
  assert.match(grep.text, /hits=3\n/);
  assert.match(grep.text, /\[stopped at max_results=3; narrow with path or glob, or raise max_results \(hard max 3\)\]$/);
  const trimmed = await call('grep', { repo: 'fix/repo', query: 'xxxx', path: 'long.txt' });
  assert.match(trimmed.text, /^long\.txt:1: needle x{13}\.\.\.$/m);
  // read_files returns >80k chars untruncated by default, and still honors explicit max_total_chars
  const fullMany = await call('read_files', { repo: 'fix/repo', paths: ['large.txt', 'big.txt'] });
  assert.equal(fullMany.isError, undefined);
  assert.equal(fullMany.content.length, 2);
  assert.ok(fullMany.text.length > 80_000);
  const many = await call('read_files', { repo: 'fix/repo', paths: ['README.md', 'big.txt', 'src/a.ts', 'src/deep/b.ts'], max_total_chars: 150 });
  assert.match(many.content[1]!.text!, /next start_line=/);
  assert.match(many.content.at(-1)!.text!, /^Skipped, total cap of 150 chars reached; read them with read_file: /);
});

test('binary files are reported, not dumped', async () => {
  const { call } = await connect(LOCAL);
  const r = await call('read_file', { repo: 'fix/repo', path: 'bin.dat' });
  assert.equal(r.isError, undefined);
  assert.match(r.text, /^fix\/repo@main \([0-9a-f]{7}\) bin\.dat\n\[binary file, 10 bytes; content not shown\]$/);
  assert.ok(!(await call('grep', { repo: 'fix/repo', query: 'needle', max_results: 500 })).text.includes('bin.dat'));
});

test('grep: path as dir, path as file, glob, regex', async () => {
  const { call } = await connect(LOCAL);
  const dir = await call('grep', { repo: 'fix/repo', query: 'needle', path: 'src', glob: '*.ts' });
  assert.match(dir.text, /^src\/deep\/b\.ts:1: needle deep$/m);
  assert.ok(!dir.text.includes('README'));
  const file = await call('grep', { repo: 'fix/repo', query: 'needle', path: 'src/[id]/page.ts' });
  assert.match(file.text, /hits=1\nsrc\/\[id\]\/page\.ts:1: needle bracket$/);
  const glob = await call('grep', { repo: 'fix/repo', query: 'needle', glob: 'src/deep/*' });
  assert.match(glob.text, /hits=1\n/);
  const re = await call('grep', { repo: 'fix/repo', query: 'const [ab] =', regex: true });
  assert.match(re.text, /hits=2\n/);
  const none = await call('grep', { repo: 'fix/repo', query: 'zzz-not-there' });
  assert.match(none.text, /hits=0\nNo matches\.$/);
});

test('A5: grep context merges windows, preserves indentation, and keeps context=0 byte-identical', async () => {
  const { call } = await connect(LOCAL);
  const plain = await call('grep', { repo: 'fix/repo', query: 'ctx-needle' });
  const zero = await call('grep', { repo: 'fix/repo', query: 'ctx-needle', context: 0 });
  assert.equal(zero.text, plain.text);

  const ctx = await call('grep', { repo: 'fix/repo', query: 'ctx-needle', context: 1 });
  assert.equal(ctx.isError, undefined);
  assert.match(ctx.text, /=== src\/indented\.ts ===/);
  // Lines 3 and 5 with context=1 merge into one contiguous window 2..6 with indentation preserved
  assert.match(ctx.text, /2- {3}let x1 = 1;\n3: {5}const match1 = "ctx-needle";\n4- {3}let x2 = 2;\n5: {5}const match2 = "ctx-needle";\n6- {3}let x3 = 3;/);
  // Line 10 is non-adjacent -> separated by --
  assert.match(ctx.text, /\n--\n9- {3}let x6 = 6;\n10: {5}const match3 = "ctx-needle";\n11- {3}return x6;/);
});

test('B8: list_files glob filters before cap, read_files supports line ranges, and missing params error clearly', async () => {
  const { call } = await connect({ ...LOCAL, REPOPEEK_LIST_MAX_ENTRIES: '2' });
  const filtered = await call('list_files', { repo: 'fix/repo', glob: '*indented*' });
  assert.equal(filtered.isError, undefined);
  assert.match(filtered.text, /glob=\*indented\* entries=1\nsrc\/indented\.ts/);

  const badGlob = await call('list_files', { repo: 'fix/repo', glob: ':(exclude)*.ts' });
  assert.equal(badGlob.isError, true);
  assert.match(badGlob.text, /pathspec magic/);

  const ranged = await call('read_files', {
    repo: 'fix/repo',
    paths: ['README.md', { path: 'big.txt', start_line: 100, end_line: 102 }],
  });
  assert.equal(ranged.isError, undefined);
  assert.equal(ranged.content.length, 2);
  assert.match(ranged.content[1]!.text!, /big\.txt lines 100-102 of 2000\n100\tline 100\n101\tline 101\n102\tline 102$/);

  const emptyRepo = await call('read_file', { repo: '', path: 'README.md' });
  assert.equal(emptyRepo.isError, true);
  assert.match(emptyRepo.text, /repo is required/);
});

test('github mode: bare clone on first use, fetch picks up new commits', async () => {
  const { call, registry } = await connect({ ALLOWED_REPOS: 'gh/*' }, () => bare);
  assert.match((await call('list_repos')).text, /\(none yet\)/);
  assert.match((await call('read_file', { repo: 'gh/origin', path: 'README.md' })).text, /hello needle/);
  assert.match((await call('list_repos')).text, /gh\/origin {2}default_branch=main {2}source=github/);
  writeFileSync(join(work, 'NEW.md'), 'fresh\n');
  git(work, 'add', 'NEW.md');
  git(work, 'commit', '-qm', 'new');
  git(work, 'push', '-q', bare, 'main');
  await registry.syncAll();
  assert.match((await call('read_file', { repo: 'gh/origin', path: 'NEW.md' })).text, /1\tfresh/);
  const failed = await connect({ ALLOWED_REPOS: 'gh/missing' }, () => join(root, 'missing.git'));
  const r = await failed.call('list_files', { repo: 'gh/missing' });
  assert.match(r.text, /^Error: could not clone gh\/missing from GitHub/);
});

test('W1-5: resolve_ref returns exact 40-char SHA + timestamp and compare_commits returns file stats + capped diff without secrets', async () => {
  const { call } = await connect(LOCAL);
  const v1 = await call('resolve_ref', { repo: 'fix/repo', ref: 'v1' });
  assert.equal(v1.isError, undefined);
  assert.match(v1.text, /^repo: fix\/repo\nref: v1\nsha: [0-9a-f]{40}\ncommitted_at: \d{4}-\d{2}-\d{2}T/m);

  writeFileSync(join(work, 'src/a.ts'), 'export const a = "updated";\nconst b = 2;\n');
  writeFileSync(join(work, '.env'), 'TOKEN=changed-secret\n');
  git(work, 'add', 'src/a.ts', '.env');
  git(work, 'commit', '-qm', 'update a and secret');

  const cmp = await call('compare_commits', { repo: 'fix/repo', base: 'HEAD~1', head: 'HEAD' });
  assert.equal(cmp.isError, undefined);
  assert.match(cmp.text, /files=1 \(\+1\/-1\)/);
  assert.match(cmp.text, /\+1\/-1 src\/a\.ts/);
  assert.match(cmp.text, /-export const a = "needle";\n\+export const a = "updated";/);
  assert.ok(!cmp.text.includes('.env') && !cmp.text.includes('changed-secret'), 'compare_commits must exclude secrets');

  const capped = await call('compare_commits', { repo: 'fix/repo', base: 'HEAD~1', head: 'HEAD', max_chars: 40 });
  assert.match(capped.text, /\[truncated diff at 40 chars of \d+ total; pass path or higher max_chars\]$/);

  // Full diff >100k chars returns untruncated by default (no 40k/100k cap)
  writeFileSync(join(work, 'big-diff.txt'), Array.from({ length: 2500 }, (_, i) => `diff-line-${i} ${'z'.repeat(45)}`).join('\n') + '\n');
  git(work, 'add', 'big-diff.txt');
  git(work, 'commit', '-qm', 'add large diff file');
  const fullDiff = await call('compare_commits', { repo: 'fix/repo', base: 'HEAD~1', head: 'HEAD' });
  assert.equal(fullDiff.isError, undefined);
  assert.ok(fullDiff.text.length > 120_000, `expected >120k diff chars, got ${fullDiff.text.length}`);
  assert.ok(!fullDiff.text.includes('[truncated diff'));
});

test('SEC-250: compare_commits treats crafted filenames (* and non-ASCII) literally so secret files are never widened into diff', async () => {
  const { call } = await connect(LOCAL);
  writeFileSync(join(work, '.env'), 'TOP_SECRET_LEAK=must-never-appear\n');
  writeFileSync(join(work, '*'), 'literal star file\n');
  writeFileSync(join(work, '日本語.txt'), 'unicode content\n');
  git(work, 'add', '.env', '*', '日本語.txt');
  git(work, 'commit', '-qm', 'add star, unicode, and secret');

  const cmp = await call('compare_commits', { repo: 'fix/repo', base: 'HEAD~1', head: 'HEAD' });
  assert.equal(cmp.isError, undefined);
  assert.match(cmp.text, /files=2 \(\+2\/-0\)/);
  assert.match(cmp.text, /\+1\/-0 \*/);
  assert.match(cmp.text, /\+1\/-0 日本語\.txt/);
  assert.match(cmp.text, /\+literal star file/);
  assert.match(cmp.text, /\+unicode content/);
  assert.ok(!cmp.text.includes('.env') && !cmp.text.includes('TOP_SECRET_LEAK'), 'crafted * filename must not pull .env into diff');
});

test('SEC-251: compare_commits excludes secret files under a directory that shares a kept file name (both directions)', async () => {
  const { call } = await connect(LOCAL);
  writeFileSync(join(work, 'sec251-cfg'), 'plain config file\n');
  git(work, 'add', 'sec251-cfg');
  git(work, 'commit', '-qm', 'add plain config file');

  git(work, 'rm', '-q', 'sec251-cfg');
  mkdirSync(join(work, 'sec251-cfg'), { recursive: true });
  writeFileSync(join(work, 'sec251-cfg/.env'), 'DIR_SECRET_TOKEN=never-leak-this\n');
  writeFileSync(join(work, 'sec251-cfg/app.txt'), 'app setting\n');
  git(work, 'add', '-A');
  git(work, 'commit', '-qm', 'replace sec251-cfg file with dir holding .env and app.txt');

  // Forward: file -> directory holding .env
  const fwd = await call('compare_commits', { repo: 'fix/repo', base: 'HEAD~1', head: 'HEAD' });
  assert.equal(fwd.isError, undefined);
  assert.match(fwd.text, /files=2 \(\+1\/-1\)/);
  assert.match(fwd.text, /-plain config file/);
  assert.match(fwd.text, /\+app setting/);
  assert.ok(!fwd.text.includes('.env') && !fwd.text.includes('DIR_SECRET_TOKEN'), 'forward diff must exclude sec251-cfg/.env');

  // Reverse: directory holding .env -> file
  const rev = await call('compare_commits', { repo: 'fix/repo', base: 'HEAD', head: 'HEAD~1' });
  assert.equal(rev.isError, undefined);
  assert.match(rev.text, /files=2 \(\+1\/-1\)/);
  assert.match(rev.text, /\+plain config file/);
  assert.match(rev.text, /-app setting/);
  assert.ok(!rev.text.includes('.env') && !rev.text.includes('DIR_SECRET_TOKEN'), 'reverse diff must exclude sec251-cfg/.env');
});

test('diagram files: *secret* exempt only on non-dot terminal .c4/.machine.json files with hasPrivateKey guard (C6)', async () => {
  const { call } = await connect(LOCAL);
  const fakeKey = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEA1234567890abcdef', '-----END RSA PRIVATE KEY-----'].join('\n');
  const diagFiles: Record<string, string> = {
    'diag/secret-request.machine.json': '{"id":"secret-req","tag":"diag-clean-needle"}\n',
    'diag/usage/secret-handle.machine.json': '{"id":"secret-handle","tag":"diag-clean-needle"}\n',
    'diag/modules/secrets.c4': 'model { // diag-clean-needle\n}\n',
    'diag/.c4': 'dotfile diag-dot-needle\n',
    'diag/.machine.json': '{"tag":"diag-dot-needle"}\n',
    'diag/.secret.c4': 'dotfile diag-dot-needle\n',
    'diag/.secret.machine.json': '{"tag":"diag-dot-needle"}\n',
    'diag/secrets/foo.machine.json': '{"tag":"diag-blocked-needle"}\n',
    'diag/secret.c4/notes.txt': 'diag-blocked-needle\n',
    'diag/.env.secret.machine.json': '{"tag":"diag-blocked-needle"}\n',
    'diag/.env.c4': 'diag-blocked-needle\n',
    'diag/id_rsa_secret.machine.json': '{"tag":"diag-blocked-needle"}\n',
    'diag/id_ed25519.c4': 'diag-blocked-needle\n',
    'diag/custom-secret.machine.json': '{"tag":"diag-custom-needle"}\n',
    'diag/leaked-secret.machine.json': `{"tag":"diag-key-needle","k":${JSON.stringify(fakeKey)}}\n`,
    'diag/leaked-secret.c4': `// diag-key-needle\n// ${fakeKey}\n`,
  };
  for (const [p, body] of Object.entries(diagFiles)) {
    mkdirSync(dirname(join(work, p)), { recursive: true });
    writeFileSync(join(work, p), body);
  }
  git(work, 'add', 'diag');
  git(work, 'commit', '-qm', 'add diagram test matrix');

  // list_files shows clean terminal non-dot diagram files and hides dot-prefixed, dirs, and ALWAYS_SECRET_PATTERNS
  const ls = await call('list_files', { repo: 'fix/repo', path: 'diag' });
  assert.equal(ls.isError, undefined);
  for (const allowed of ['diag/secret-request.machine.json', 'diag/usage/secret-handle.machine.json', 'diag/modules/secrets.c4']) {
    assert.ok(ls.text.includes(allowed), `list_files must show ${allowed}`);
  }
  for (const blocked of ['.secret.c4', '.secret.machine.json', 'diag/secrets/', 'diag/secret.c4/', '.env.secret.machine.json', '.env.c4', 'id_rsa_secret.machine.json', 'id_ed25519.c4']) {
    assert.ok(!ls.text.includes(blocked), `list_files must hide ${blocked}`);
  }
  assert.equal(DIAGRAM_FILE_EXT.test('.c4'), false);
  assert.equal(DIAGRAM_FILE_EXT.test('.machine.json'), false);

  // Directory named secret.c4 stays blocked on list_files and grep (resolved tree)
  assert.equal((await call('list_files', { repo: 'fix/repo', path: 'diag/secret.c4' })).isError, true);
  assert.equal((await call('grep', { repo: 'fix/repo', query: 'needle', path: 'diag/secret.c4' })).isError, true);

  // read_file allows clean *secret* diagrams and blocks dot-prefixed, non-terminal, ALWAYS_SECRET, and key-bearing diagrams
  for (const allowed of ['diag/secret-request.machine.json', 'diag/usage/secret-handle.machine.json', 'diag/modules/secrets.c4']) {
    assert.equal((await call('read_file', { repo: 'fix/repo', path: allowed })).isError, undefined, allowed);
  }
  for (const blocked of ['diag/.secret.c4', 'diag/.secret.machine.json', 'diag/secrets/foo.machine.json', 'diag/secret.c4/notes.txt', 'diag/.env.secret.machine.json', 'diag/.env.c4', 'diag/id_rsa_secret.machine.json', 'diag/id_ed25519.c4', 'config/my-secret.json']) {
    const r = await call('read_file', { repo: 'fix/repo', path: blocked });
    assert.equal(r.isError, true, blocked);
    assert.match(r.text, /secret-file pattern/);
  }
  for (const keyed of ['diag/leaked-secret.machine.json', 'diag/leaked-secret.c4']) {
    const r = await call('read_file', { repo: 'fix/repo', path: keyed });
    assert.equal(r.isError, true, keyed);
    assert.match(r.text, /private-key material/);
  }

  // grep suppresses private-key diagrams BEFORE building header hits= in BOTH context=0 and context=1 modes
  const g0 = await call('grep', { repo: 'fix/repo', query: 'diag-key-needle', path: 'diag' });
  assert.match(g0.text, /hits=0\nNo matches\./);
  assert.ok(!g0.text.includes('leaked-secret'));
  const g1 = await call('grep', { repo: 'fix/repo', query: 'diag-key-needle', path: 'diag', context: 1 });
  assert.match(g1.text, /hits=0\nNo matches\./);
  assert.ok(!g1.text.includes('leaked-secret'));
  const gClean = await call('grep', { repo: 'fix/repo', query: 'diag-clean-needle', path: 'diag' });
  assert.match(gClean.text, /hits=3\n/);

  // compare_commits handles one-sided added blobs cleanly: includes clean diagrams, excludes leaked/blocked ones
  const addCmp = await call('compare_commits', { repo: 'fix/repo', base: 'HEAD~1', head: 'HEAD', path: 'diag' });
  assert.equal(addCmp.isError, undefined);
  assert.ok(addCmp.text.includes('diag/secret-request.machine.json'));
  assert.ok(addCmp.text.includes('diag/modules/secrets.c4'));
  assert.ok(!addCmp.text.includes('leaked-secret') && !addCmp.text.includes('PRIVATE KEY'));
  assert.ok(!addCmp.text.includes('.secret.c4') && !addCmp.text.includes('.env.secret'));

  // One-sided deletion commit also succeeds without error and still hides leaked-secret
  git(work, 'rm', '-q', 'diag/secret-request.machine.json', 'diag/leaked-secret.machine.json');
  git(work, 'commit', '-qm', 'delete clean and leaked diagram files');
  const delCmp = await call('compare_commits', { repo: 'fix/repo', base: 'HEAD~1', head: 'HEAD', path: 'diag' });
  assert.equal(delCmp.isError, undefined);
  assert.ok(delCmp.text.includes('diag/secret-request.machine.json'));
  assert.ok(!delCmp.text.includes('leaked-secret') && !delCmp.text.includes('PRIVATE KEY'));

  // Operator-supplied REPOPEEK_SECRET_PATTERNS overrides diagram exemption
  const { call: callCustom } = await connect({ ...LOCAL, REPOPEEK_SECRET_PATTERNS: '*custom*' });
  const customBlocked = await callCustom('read_file', { repo: 'fix/repo', path: 'diag/custom-secret.machine.json' });
  assert.equal(customBlocked.isError, true);
  assert.match(customBlocked.text, /secret-file pattern/);
});
