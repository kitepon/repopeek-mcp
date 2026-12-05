/**
 * Encryption of the OAuth store (oauth.enc) with ONE data key.
 * Key source: REPOPEEK_AUTH_SOCKET set = a random data key wrapped by the BellTeam authentication module
 * (wrap/unwrap), the wrapped blob beside the store, the unwrapped key in process memory only;
 * otherwise REPOPEEK_STORE_KEY (base64, 32 bytes) for standalone users.
 *
 * File layout: "RPM1" (4) + iv (12) + tag (16) + AES-256-GCM ciphertext.
 * Key blob file (JSON): { v: 1, name: <module key name>, blob: <base64 module blob> } — keep the name
 * with the blob so a rotation can unwrap with the old name and wrap with the new one.
 */

import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { readFile, writeFile, mkdir, link, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { callAuth } from './auth-module.js';

const MAGIC = Buffer.from('RPM1');
const IV_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const KEY_AAD = 'repopeek-mcp:store-key';

const hasMagic = (data: Buffer): boolean => data.subarray(0, MAGIC.length).equals(MAGIC);

export class StoreCipher {
  private key: Promise<Buffer> | undefined;

  constructor(private readonly loadKey: () => Promise<Buffer>) {}

  /** For tests and the module-less case where the caller already holds a 32-byte key. */
  static fixed(key: Buffer): StoreCipher {
    if (key.length !== KEY_LENGTH) throw new Error('store cipher: key must be 32 bytes');
    return new StoreCipher(async () => key);
  }

  /** Data key wrapped by the authentication module; the blob file is created on first use. */
  static fromModule(opts: { blobPath: string; socketPath: string; keyName?: string; backoffMs?: number[] }): StoreCipher {
    return new StoreCipher(() => moduleKey(opts));
  }

  /** Module-wrapped key when REPOPEEK_AUTH_SOCKET is set, else REPOPEEK_STORE_KEY; neither = every use fails with a hint. */
  static fromEnv(dataDir: string, env: NodeJS.ProcessEnv = process.env): StoreCipher {
    if (env.REPOPEEK_AUTH_SOCKET) {
      return StoreCipher.fromModule({
        blobPath: join(dataDir, 'store-key.json'),
        socketPath: env.REPOPEEK_AUTH_SOCKET,
        keyName: env.REPOPEEK_WRAP_KEY_NAME || undefined,
      });
    }
    if (env.REPOPEEK_STORE_KEY) {
      const key = Buffer.from(env.REPOPEEK_STORE_KEY, 'base64');
      if (key.length !== KEY_LENGTH) throw new Error('REPOPEEK_STORE_KEY must be base64 of exactly 32 bytes');
      return StoreCipher.fixed(key);
    }
    return new StoreCipher(async () => {
      throw new Error('oauth store: set REPOPEEK_STORE_KEY (base64, 32 bytes) or REPOPEEK_AUTH_SOCKET');
    });
  }

  private getKey(): Promise<Buffer> {
    if (!this.key) {
      this.key = this.loadKey().catch((err) => {
        this.key = undefined; // a down module must not stick: the next call tries again
        throw err;
      });
    }
    return this.key;
  }

  async encrypt(plain: Buffer): Promise<Buffer> {
    const iv = randomBytes(IV_LENGTH);
    const cipher = createCipheriv('aes-256-gcm', await this.getKey(), iv);
    const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ct]);
  }

  async decrypt(data: Buffer): Promise<Buffer> {
    if (!hasMagic(data)) throw new Error('store: unrecognized file format');
    if (data.length < MAGIC.length + IV_LENGTH + TAG_LENGTH) throw new Error('store: encrypted file is truncated');
    const iv = data.subarray(MAGIC.length, MAGIC.length + IV_LENGTH);
    const tag = data.subarray(MAGIC.length + IV_LENGTH, MAGIC.length + IV_LENGTH + TAG_LENGTH);
    const ct = data.subarray(MAGIC.length + IV_LENGTH + TAG_LENGTH);
    const decipher = createDecipheriv('aes-256-gcm', await this.getKey(), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  }
}

type KeyBlob = { v: 1; name: string; blob: string };

async function readBlob(path: string): Promise<KeyBlob | undefined> {
  try {
    const raw = JSON.parse(await readFile(path, 'utf8')) as Partial<KeyBlob>;
    if (raw.v !== 1 || typeof raw.name !== 'string' || typeof raw.blob !== 'string') {
      throw new Error('store key: unrecognized blob file');
    }
    return raw as KeyBlob;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

async function unwrapKey(opts: { socketPath: string; backoffMs?: number[] }, b: KeyBlob): Promise<Buffer> {
  const data = await callAuth(opts.socketPath, { op: 'unwrap', name: b.name, data: b.blob, aad: KEY_AAD }, opts);
  const key = Buffer.from(data, 'base64');
  if (key.length !== KEY_LENGTH) throw new Error('store key: unwrapped key has the wrong length');
  return key;
}

async function moduleKey(opts: { blobPath: string; socketPath: string; keyName?: string; backoffMs?: number[] }): Promise<Buffer> {
  const existing = await readBlob(opts.blobPath);
  if (existing) return unwrapKey(opts, existing);

  if (!opts.keyName) throw new Error('store key: no blob file yet and REPOPEEK_WRAP_KEY_NAME is not set');
  const key = randomBytes(KEY_LENGTH);
  const blob = await callAuth(opts.socketPath, { op: 'wrap', name: opts.keyName, data: key.toString('base64'), aad: KEY_AAD }, opts);
  const body: KeyBlob = { v: 1, name: opts.keyName, blob };
  await mkdir(dirname(opts.blobPath), { recursive: true, mode: 0o700 });
  const tmp = `${opts.blobPath}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(body), { mode: 0o600 });
  try {
    // link() fails if another process created the blob first: two data keys would lose data, so the first one wins.
    await link(tmp, opts.blobPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    return unwrapKey(opts, (await readBlob(opts.blobPath))!);
  } finally {
    await unlink(tmp).catch(() => undefined);
  }
  return key;
}
