import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { loadConfig } from '../repo/config.js';
import { StoreCipher } from '../utils/store-cipher.js';
import { createHttpApp } from './http.js';

const root = mkdtempSync(join(tmpdir(), 'repopeek-http-'));
const work = join(root, 'work');
execFileSync('git', ['init', '-q', '-b', 'main', work]);
writeFileSync(join(work, 'README.md'), 'hello\n');
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A'], { cwd: work });
execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'x'], { cwd: work });

const token = randomBytes(24).toString('base64url');
const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the test walks arbitrary JSON-RPC bodies
async function parseMcpBody(res: Response): Promise<Record<string, any>> {
  const text = await res.text();
  if ((res.headers.get('content-type') || '').includes('application/json')) return JSON.parse(text);
  const data = text.split('\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6));
  assert.ok(data.length > 0, `expected SSE data, got: ${text.slice(0, 300)}`);
  return JSON.parse(data[data.length - 1]!);
}

async function start(t: { after: (fn: () => unknown) => void }) {
  const config = loadConfig({ ALLOWED_REPOS: 'fix/repo', REPOPEEK_LOCAL_REPOS: `fix/repo=${work}`, REPOPEEK_DATA_DIR: mkdtempSync(join(root, 'data-')) });
  const app = createHttpApp({
    config, authToken: token, publicUrl: 'http://127.0.0.1', disableOAuthRateLimit: true,
    cipher: StoreCipher.fixed(randomBytes(32)),
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise<void>((r) => server.once('listening', r));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, config };
}

const rpc = (id: number, method: string, params: unknown = {}) => JSON.stringify({ jsonrpc: '2.0', id, method, params });

test('/mcp without or with a wrong Bearer is 401; /health is open; GET /mcp is 405', async (t) => {
  const { origin } = await start(t);
  const noAuth = await fetch(`${origin}/mcp`, { method: 'POST', headers, body: rpc(1, 'tools/list') });
  assert.equal(noAuth.status, 401);
  assert.match(noAuth.headers.get('www-authenticate') ?? '', /resource_metadata=/);
  const wrong = await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...headers, authorization: 'Bearer nope' }, body: rpc(1, 'tools/list') });
  assert.equal(wrong.status, 401);
  assert.deepEqual(await (await fetch(`${origin}/health`)).json(), { status: 'ok', service: 'repopeek-mcp' });
  assert.equal((await fetch(`${origin}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status, 405);
});

test('stateless HTTP with Bearer: initialize, tools/list, tools/call', async (t) => {
  const { origin } = await start(t);
  const h = { ...headers, authorization: `Bearer ${token}` };
  const init = await fetch(`${origin}/mcp`, {
    method: 'POST', headers: h,
    body: rpc(1, 'initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 't', version: '0' } }),
  });
  assert.equal(init.status, 200);
  assert.equal(init.headers.get('mcp-session-id'), null);
  assert.equal((await parseMcpBody(init)).result.serverInfo.name, 'repopeek-mcp');
  const list = await parseMcpBody(await fetch(`${origin}/mcp`, { method: 'POST', headers: h, body: rpc(2, 'tools/list') }));
  assert.deepEqual(list.result.tools.map((x: { name: string }) => x.name).sort(), ['grep', 'list_files', 'list_repos', 'read_file', 'read_files']);
  const call = await parseMcpBody(await fetch(`${origin}/mcp`, {
    method: 'POST', headers: h, body: rpc(3, 'tools/call', { name: 'read_file', arguments: { repo: 'fix/repo', path: 'README.md' } }),
  }));
  assert.deepEqual(call.result.content.map((c: { type: string }) => c.type), ['text']);
  assert.match(call.result.content[0].text, /1\thello/);
});

test('OAuth: register, authorize with the shared token, exchange, call /mcp; store is encrypted', async (t) => {
  const { origin, config } = await start(t);
  const reg = await (await fetch(`${origin}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['http://localhost/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }),
  })).json() as { client_id: string };
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = { client_id: reg.client_id, redirect_uri: 'http://localhost/cb', response_type: 'code', code_challenge: challenge, code_challenge_method: 'S256', state: 's' };
  const form = await fetch(`${origin}/authorize?${new URLSearchParams(q)}`, { redirect: 'manual' });
  assert.equal(form.status, 200);
  assert.match(await form.text(), /name="password"/);
  const bad = await fetch(`${origin}/authorize`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...q, password: 'wrong' }) });
  assert.match(await bad.text(), /Wrong token/);
  const ok = await fetch(`${origin}/authorize`, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...q, password: token }) });
  assert.equal(ok.status, 302);
  const code = new URL(ok.headers.get('location')!).searchParams.get('code')!;
  const tok = await (await fetch(`${origin}/token`, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, client_id: reg.client_id, redirect_uri: 'http://localhost/cb', resource: `${origin.replace(/:\d+$/, '')}/mcp` }),
  })).json() as { access_token: string };
  assert.ok(tok.access_token, JSON.stringify(tok));
  const res = await fetch(`${origin}/mcp`, { method: 'POST', headers: { ...headers, authorization: `Bearer ${tok.access_token}` }, body: rpc(1, 'tools/list') });
  assert.equal(res.status, 200);
  const stored = readFileSync(join(config.dataDir, 'oauth.enc'));
  assert.equal(stored.subarray(0, 4).toString(), 'RPM1');
  assert.ok(!stored.includes(Buffer.from(tok.access_token)));
});
