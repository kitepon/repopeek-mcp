import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SignJWT, generateKeyPair, exportJWK, createLocalJWKSet } from 'jose';
import { loadConfig } from '../repo/config.js';
import { StoreCipher } from '../utils/store-cipher.js';
import { createHttpApp, type HttpAppOptions } from './http.js';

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

async function start(t: { after: (fn: () => unknown) => void }, extra: Partial<HttpAppOptions> = {}) {
  const config = loadConfig({ ALLOWED_REPOS: 'fix/repo', REPOPEEK_LOCAL_REPOS: `fix/repo=${work}`, REPOPEEK_DATA_DIR: mkdtempSync(join(root, 'data-')) });
  const app = createHttpApp({
    config, authToken: token, publicUrl: 'http://127.0.0.1', disableOAuthRateLimit: true,
    cipher: StoreCipher.fixed(randomBytes(32)),
    allowedRedirectUris: ['http://localhost/cb'],
    ...extra,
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
  assert.deepEqual(list.result.tools.map((x: { name: string }) => x.name).sort(), ['compare_commits', 'get_commit_checks', 'grep', 'list_files', 'list_open_pulls', 'list_repos', 'read_file', 'read_files', 'read_image', 'resolve_ref']);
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

  // SEC-204 (token-form mode): known client_id without token gets no code (login form returned)
  const retry = await fetch(`${origin}/authorize?${new URLSearchParams(q)}`, { redirect: 'manual' });
  assert.equal(retry.status, 200);
  assert.equal(retry.headers.get('location'), null);
  assert.match(await retry.text(), /name="password"/);
});

test('SEC-204: Access mode & /register refuse unbound redirect_uri and allow bound redirect_uri', async (t) => {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = await exportJWK(publicKey);
  jwk.kid = 'k1';
  const jwks = createLocalJWKSet({ keys: [jwk] });
  const jwt = await new SignJWT({ email: 'owner@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer('https://team.cloudflareaccess.com')
    .setAudience('aud-1')
    .setExpirationTime('5m')
    .sign(privateKey);

  const { origin } = await start(t, {
    access: { teamDomain: 'team.cloudflareaccess.com', aud: 'aud-1', emails: [], jwks },
    allowedRedirectUris: ['https://allowed.example/cb'],
  });

  // Unbound redirect_uri on /register is refused (400)
  const badReg = await fetch(`${origin}/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code'], response_types: ['code'] }),
  });
  assert.equal(badReg.status, 400);

  // Valid Access JWT + unbound redirect_uri -> 4xx and no code
  const challenge = createHash('sha256').update(randomBytes(32)).digest('base64url');
  const badAuth = await fetch(`${origin}/authorize?${new URLSearchParams({
    client_id: 'evil-client', redirect_uri: 'https://evil.example/cb', response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256', state: 's1',
  })}`, { redirect: 'manual', headers: { 'cf-access-jwt-assertion': jwt } });
  assert.ok(badAuth.status >= 400 && badAuth.status < 500, `expected 4xx, got ${badAuth.status}`);
  assert.equal(badAuth.headers.get('location'), null);

  // Valid Access JWT + bound redirect_uri -> 302 with code
  const okAuth = await fetch(`${origin}/authorize?${new URLSearchParams({
    client_id: 'bound-client', redirect_uri: 'https://allowed.example/cb', response_type: 'code',
    code_challenge: challenge, code_challenge_method: 'S256', state: 's2',
  })}`, { redirect: 'manual', headers: { 'cf-access-jwt-assertion': jwt } });
  assert.equal(okAuth.status, 302);
  const loc = new URL(okAuth.headers.get('location')!);
  assert.equal(loc.origin + loc.pathname, 'https://allowed.example/cb');
  assert.ok(loc.searchParams.get('code'));
});

test('SEC-205: failed first load of oauth.enc is not cached; next call after recovery succeeds', async (t) => {
  const key = randomBytes(32);
  const realCipher = StoreCipher.fixed(key);
  const storeDir = mkdtempSync(join(root, 'sec205-'));
  const storePath = join(storeDir, 'oauth.enc');
  const accessToken = 'tok-after-recovery';
  const encrypted = await realCipher.encrypt(Buffer.from(JSON.stringify({
    version: 1, clients: {}, refresh: {}, trustedClientIds: [],
    access: { [accessToken]: { clientId: 'c1', scopes: ['mcp'], resource: 'http://127.0.0.1/mcp' } },
  })));
  writeFileSync(storePath, encrypted);

  let failFirst = true;
  const flakyCipher = new StoreCipher(async () => {
    if (failFirst) {
      failFirst = false;
      throw new Error('auth module temporarily unavailable');
    }
    return key;
  });

  const { origin } = await start(t, { oauthStorePath: storePath, cipher: flakyCipher });
  const first = await fetch(`${origin}/mcp`, {
    method: 'POST', headers: { ...headers, authorization: `Bearer ${accessToken}` }, body: rpc(1, 'tools/list'),
  });
  assert.equal(first.status, 401);

  const second = await fetch(`${origin}/mcp`, {
    method: 'POST', headers: { ...headers, authorization: `Bearer ${accessToken}` }, body: rpc(2, 'tools/list'),
  });
  assert.equal(second.status, 200);
});

test('SEC-206: startup guard refuses whitespace-only or non-64-hex REPOPEEK_TOKEN_SHA256', () => {
  for (const bad of ['   ', 'not-a-sha256']) {
    const res = spawnSync(process.execPath, ['dist/server/http.js'], {
      cwd: process.cwd(),
      env: { ...process.env, REPOPEEK_TOKEN_SHA256: bad, PORT: '0' },
      encoding: 'utf8',
    });
    assert.equal(res.status, 1, `expected exit 1 for ${JSON.stringify(bad)}, got ${res.status}`);
  }
});
