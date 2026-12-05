import assert from 'node:assert/strict';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { callAuth } from './auth-module.js';
import { StoreCipher } from './store-cipher.js';

// Fake of the module's caller socket: AES-256-GCM wrap/unwrap under a key that never leaves this function.
const MODULE_KEY = randomBytes(32);
type Req = { op: string; name: string; data: string; aad?: string };

async function fakeModule(dir: string, opts: { down?: () => boolean } = {}): Promise<{ path: string; server: Server; seen: Req[] }> {
  const path = join(dir, 'repopeek-mcp.sock');
  const seen: Req[] = [];
  const server = createServer((sock) => {
    let buf = '';
    sock.on('data', (c) => {
      buf += c.toString();
      if (!buf.includes('\n')) return;
      const req = JSON.parse(buf.split('\n')[0]!) as Req;
      seen.push(req);
      let res: unknown;
      if (opts.down?.()) {
        res = { outcome: 'error', error: 'The authentication module is not running.' };
      } else if (req.name !== 'test-key') {
        res = { outcome: 'not-registered' };
      } else if (req.op === 'wrap') {
        const iv = randomBytes(12);
        const c1 = createCipheriv('aes-256-gcm', MODULE_KEY, iv);
        c1.setAAD(Buffer.from(req.aad ?? ''));
        const ct = Buffer.concat([c1.update(Buffer.from(req.data, 'base64')), c1.final()]);
        res = { outcome: 'granted', data: Buffer.concat([iv, ct, c1.getAuthTag()]).toString('base64') };
      } else {
        try {
          const blob = Buffer.from(req.data, 'base64');
          const dc = createDecipheriv('aes-256-gcm', MODULE_KEY, blob.subarray(0, 12));
          dc.setAAD(Buffer.from(req.aad ?? ''));
          dc.setAuthTag(blob.subarray(blob.length - 16));
          const out = Buffer.concat([dc.update(blob.subarray(12, blob.length - 16)), dc.final()]);
          res = { outcome: 'granted', data: out.toString('base64') };
        } catch {
          res = { outcome: 'error', error: 'Cannot unwrap.' };
        }
      }
      sock.end(JSON.stringify(res) + '\n');
    });
  });
  await new Promise<void>((r) => server.listen(path, r));
  return { path, server, seen };
}

test('data key is created once, wrapped by the module, and never stored in clear', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rpm-cipher-'));
  const mod = await fakeModule(dir);
  t.after(() => mod.server.close());
  const blobPath = join(dir, 'store-key.json');
  const opts = { blobPath, socketPath: mod.path, keyName: 'test-key', backoffMs: [] };

  const a = StoreCipher.fromModule(opts);
  const sealed = await a.encrypt(Buffer.from('{"hello":"world"}'));
  assert.equal((await a.decrypt(sealed)).toString(), '{"hello":"world"}');

  // a fresh process reads the blob and unwraps it: same key, no second wrap
  const b = StoreCipher.fromModule(opts);
  assert.equal((await b.decrypt(sealed)).toString(), '{"hello":"world"}');
  assert.deepEqual(mod.seen.map((r) => r.op), ['wrap', 'unwrap']);
  assert.ok(mod.seen.every((r) => r.aad === 'repopeek-mcp:store-key'));

  const blob = JSON.parse(await readFile(blobPath, 'utf8')) as { name: string; blob: string };
  assert.equal(blob.name, 'test-key');
  assert.ok(Buffer.from(blob.blob, 'base64').length <= 1024);
  const key = Buffer.from(mod.seen[0]!.data, 'base64');
  assert.equal(sealed.includes(key), false);
});

test('a tampered store file is rejected', async () => {
  const c = StoreCipher.fixed(randomBytes(32));
  const sealed = await c.encrypt(Buffer.from('payload'));
  sealed[sealed.length - 1] ^= 1;
  await assert.rejects(c.decrypt(sealed));
});

test('module down: retries, then fails; a later call works once the module is back', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rpm-down-'));
  let down = true;
  const mod = await fakeModule(dir, { down: () => down });
  t.after(() => mod.server.close());
  const cipher = StoreCipher.fromModule({ blobPath: join(dir, 'k.json'), socketPath: mod.path, keyName: 'test-key', backoffMs: [1, 1] });
  await assert.rejects(cipher.encrypt(Buffer.from('x')), /not running/);
  assert.equal(mod.seen.length, 3);
  down = false;
  assert.ok((await cipher.encrypt(Buffer.from('x'))).length > 0);
  await assert.rejects(callAuth(join(dir, 'missing.sock'), { op: 'wrap', name: 'n', data: '' }, { backoffMs: [1] }), /socket unavailable/);
});

test('denied and not-registered answers are errors without data', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'rpm-deny-'));
  const mod = await fakeModule(dir);
  t.after(() => mod.server.close());
  await assert.rejects(callAuth(mod.path, { op: 'wrap', name: 'other', data: 'AAAA' }, { backoffMs: [] }), /not-registered/);
});

test('fromEnv: REPOPEEK_STORE_KEY must be 32 bytes; no key source fails on use with a hint', async () => {
  const key = randomBytes(32).toString('base64');
  const c = StoreCipher.fromEnv('/nonexistent', { REPOPEEK_STORE_KEY: key });
  assert.equal((await c.decrypt(await c.encrypt(Buffer.from('ok')))).toString(), 'ok');
  assert.throws(() => StoreCipher.fromEnv('/nonexistent', { REPOPEEK_STORE_KEY: randomBytes(16).toString('base64') }), /32 bytes/);
  await assert.rejects(StoreCipher.fromEnv('/nonexistent', {}).encrypt(Buffer.from('x')), /REPOPEEK_STORE_KEY .* or REPOPEEK_AUTH_SOCKET/);
});
